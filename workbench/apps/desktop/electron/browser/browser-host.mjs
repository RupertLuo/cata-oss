// Boundary: desktop browser host.
// Owns thread browser pages and their native Electron surface; no external daemon.
// Does not own product workflows, agent prompts, EvidenceFS ingestion, or frontend rendering.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";

import { BrowserNetworkCapture, createNetworkCaptureState } from "./browser-network-capture.mjs";
import { VisibleBrowserSurface } from "./visible-browser-surface.mjs";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";
import { enforceBrowserCommandResponseBudget } from "../browser-command-response-budget.mjs";

const DEFAULT_CONTEXT_ID = "catalyst-electron";
const DEFAULT_AGENT_SESSION = "catalyst-agent-browser";
const BLANK_PAGE = "about:blank";
const NAVIGATION_TIMEOUT_MS = 15000;
const BROWSER_SURFACES = new Set([
  "user-browser",
  "artifact-preview",
  "agent-background",
  "agent-fronted",
]);

export function createBrowserHost(options = {}) {
  return new BrowserHost(options);
}

export function isHttpUrl(value = "") {
  try {
    return ["http:", "https:"].includes(new URL(String(value || "")).protocol);
  } catch {
    return false;
  }
}

class BrowserHost {
  constructor(options = {}) {
    this.mainWindowProvider = options.mainWindowProvider || (() => options.mainWindow || null);
    this.electronSession = options.electronSession || null;
    this.contextId = String(options.contextId || DEFAULT_CONTEXT_ID).trim() || DEFAULT_CONTEXT_ID;
    this.BrowserViewClass = options.BrowserViewClass || null;
    this.log = typeof options.log === "function" ? options.log : () => {};
    this.notify = typeof options.notify === "function" ? options.notify : () => {};
    // Directory for persisted screenshots. Persisting on-disk (and returning a path instead of inline
    // base64) keeps the HTTP response small — a full-page PNG easily exceeds the tool's 4MB response
    // cap and would otherwise be rejected before the model ever sees it.
    this.screenshotDir = options.screenshotDir || null;
    this.networkCapture = new BrowserNetworkCapture(options);
    this.sessions = new Map();
    this.pageEvents = new EventEmitter();
    this.pageEvents.setMaxListeners(0);
    this.selectedByOwner = new Map();
    this.zoomBySession = new Map();
    this.backgroundWindow = options.BrowserWindowClass ? new options.BrowserWindowClass({
      show: false, width: 1280, height: 800,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    }) : null;
    this.visibleSurface = new VisibleBrowserSurface(this.mainWindowProvider, undefined, {
      attached: (view) => this.backgroundWindow?.removeBrowserView(view),
      detached: (view) => { if (!this.disposed) this.backgroundWindow?.addBrowserView(view); },
    });
    this.activeSession = "catalyst-browser";
    this.started = false;
    this.disposed = false;
  }

  start() {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;
    this.log(`Browser host profile ${this.contextId} enabled`);
  }

  stop() {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.visibleSurface.hide();
    for (const page of this.sessions.values()) {
      this.networkCapture.close(page);
      closePage(page);
    }
    this.backgroundWindow?.destroy();
    this.sessions.clear();
    this.selectedByOwner.clear();
  }

  show(options = {}) {
    if (options.session) {
      this.activeSession = normalizeSessionName(options.session);
    }
    const page = this.selectedPage(this.activeSession, true);
    this.selectPage(page);
    updatePageMetadata(page, {
      surface: options.surface,
      windowMode: options.window_mode || options.windowMode,
      source: "user",
    });
    this.visibleSurface.show(page.session, options.bounds, page.view);
    return this.status(page.session);
  }

  hide(session, options) {
    const owner = normalizeSessionName(session);
    this.visibleSurface.hide(this.selectedPage(owner)?.session || owner, options);
    return this.status(owner);
  }

  suspend(session) {
    const owner = normalizeSessionName(session);
    const page = this.selectedPage(owner);
    this.visibleSurface.hide(owner, { force: true });
    if (page) {
      try {
        page.view.webContents.stop();
      } catch (error) {
        // error-policy: best-effort navigation cancellation cannot make a stale browser lease current
        recordElectronBestEffortFailure("browser.session.suspend", error);
      }
    }
    return this.status(owner);
  }

  close(options = {}) {
    const session = normalizeSessionName(options.session || this.activeSession);
    const existed = this.sessions.has(session);
    this.closeSession(session);
    return {
      ...this.status(session),
      ok: true,
      closed_session: session,
      closed: existed,
    };
  }

  setZoom(session, factor) {
    const owner = normalizeSessionName(session);
    const zoom = Math.max(0.4, Math.min(2, Number(factor) || 1));
    // Stored so it survives page navigations (setZoomFactor resets on each did-navigate) and applies
    // even if the page hasn't been created yet when the renderer requests a default zoom.
    this.zoomBySession.set(this.selectedPage(owner)?.session || owner, zoom);
    const page = this.selectedPage(owner);
    if (page) {
      try {
        page.view.webContents.setZoomFactor(zoom);
      } catch (error) {
        // error-policy: best-effort zoom leaves the current page navigation authoritative
        recordElectronBestEffortFailure("browser.zoom.apply", error);
      }
    }
    return this.status(owner);
  }

  resize(session, bounds = {}) {
    const owner = normalizeSessionName(session);
    const page = this.selectedPage(owner);
    if (page) this.visibleSurface.resize(page.session, bounds, page.view);
    return this.status(owner);
  }

  async openUrl(url, options = {}) {
    if (!isHttpUrl(url)) {
      return { ok: false, error: "Only http(s) URLs can be opened in the Cata browser." };
    }
    if (options.session) {
      this.activeSession = normalizeSessionName(options.session);
    }
    const page = this.selectedPage(this.activeSession, true);
    this.selectPage(page);
    updatePageMetadata(page, {
      surface: options.surface,
      windowMode: options.window_mode || options.windowMode,
      source: "user",
    });
    // Navigation may be requested before React has mounted and measured the docked browser panel.
    // Keep the page headless until the renderer explicitly calls show(bounds); attaching here would
    // reuse the default full-window bounds and cover the conversation while the panel is opening.
    await this.navigatePage(page, String(url));
    return this.status(page.session);
  }

  async goBack(options = {}) {
    if (options.session) {
      this.activeSession = normalizeSessionName(options.session);
    }
    const page = this.selectedPage(this.activeSession, true);
    this.selectPage(page);
    this.visibleSurface.show(page.session, null, page.view);
    if (page.view.webContents.canGoBack()) {
      page.view.webContents.goBack();
      await waitForNavigationIdle(page.view.webContents);
    }
    this.refreshPageState(page);
    return this.status(page.session);
  }

  async goForward(options = {}) {
    if (options.session) {
      this.activeSession = normalizeSessionName(options.session);
    }
    const page = this.selectedPage(this.activeSession, true);
    this.selectPage(page);
    this.visibleSurface.show(page.session, null, page.view);
    if (page.view.webContents.canGoForward()) {
      page.view.webContents.goForward();
      await waitForNavigationIdle(page.view.webContents);
    }
    this.refreshPageState(page);
    return this.status(page.session);
  }

  async reload(options = {}) {
    if (options.session) {
      this.activeSession = normalizeSessionName(options.session);
    }
    const page = this.selectedPage(this.activeSession, true);
    this.selectPage(page);
    this.visibleSurface.show(page.session, null, page.view);
    page.view.webContents.reload();
    await waitForNavigationIdle(page.view.webContents);
    this.refreshPageState(page);
    return this.status(page.session);
  }

  status(session) {
    const owner = normalizeSessionName(session || this.activeSession);
    const page = this.selectedPage(owner);
    const visible = this.visibleSurface.snapshot();
    return {
      ok: true,
      profile: this.contextId,
      connected: !this.disposed && Boolean(this.BrowserViewClass && this.electronSession),
      visible: visible.visible && (session == null || visible.session === page?.session),
      session: owner,
      visible_session: visible.session,
      url: page?.url || "",
      title: page?.title || "",
      page: page?.pageId || "",
      surface: page?.surface || inferBrowserSurface({ session: owner, source: "user" }),
      window_mode: page?.windowMode || "",
      // Read from the stored factor rather than the live webContents: the session keeps its zoom
      // across navigations, and a page that has not been created yet still has one to report.
      zoom: this.zoomBySession.get(page?.session || owner) ?? 1,
      ownerSession: this.ownerForSession(owner),
      sessions: (session == null ? [...this.sessions.values()] : this.pagesForRoot(owner)).map((entry) => serializePageEntry(entry, {
        activeSession: page?.session,
      })),
    };
  }

  async dispatchCommand(command = {}) {
    if (this.disposed) {
      return failResult(command?.id, "Electron browser bridge is stopped");
    }
    return this.handleCommand({
      ...command,
      session: normalizeSessionName(command.session || DEFAULT_AGENT_SESSION),
    });
  }

  async handleCommand(command = {}) {
    // Wrap dispatch so a thrown error becomes a readable failResult instead of a generic HTTP 500 —
    // the agent then sees the real cause (bad selector / JS threw / navigation timeout) rather than
    // a blank "command failed". Individual branches may still return their own richer failResult.
    try {
      const result = await this.runCommandAction(command);
      return enforceBrowserCommandResponseBudget(command, result);
    } catch (error) {
      const message = error && error.message ? String(error.message).slice(0, 4096) : "Electron browser command failed";
      return enforceBrowserCommandResponseBudget(command, failResult(command?.id, message));
    }
  }

  async runCommandAction(command = {}) {
    const id = command.id;
    const action = String(command.action || "");
    const sessionName = normalizeSessionName(command.session);
    if (action === "tabs" && ["new", "list"].includes(command.op)) {
      return this.handleTabs(command, { ownerSession: this.ownerForSession(sessionName) });
    }
    const page = this.resolvePageForAction(command, sessionName);
    if (!page) {
      return failResult(id, `Page not found: ${command.page || command.index}`);
    }
    updatePageMetadata(page, {
      source: "agent",
      windowMode: command.windowMode,
      surface: command.surface,
    });
    if (action !== "tabs" && !command.page) {
      this.selectPage(page);
    }
    this.emitActivity({
      action,
      source: "agent",
      session: page.session,
      url: command.url || page.url || "",
      page: page.pageId,
      surface: page.surface,
      windowMode: page.windowMode,
    });

    if (action === "navigate") {
      if (!isHttpUrl(command.url)) {
        return failResult(id, "Blocked URL scheme -- only http:// and https:// are allowed");
      }
      const timedOut = await this.navigatePage(page, String(command.url), { attachWhenVisible: false });
      return this.pageResult(id, page, { title: page.title, url: page.url, timedOut });
    }
    if (action === "extract") {
      const selector = typeof command.selector === "string" && command.selector.trim()
        ? command.selector.trim()
        : "body";
      const maxChars = clampInteger(command.maxChars, 1, 100_000, 12_000);
      const data = await page.view.webContents.executeJavaScript(`(() => {
        const selector = ${JSON.stringify(selector)};
        const maxChars = ${maxChars};
        const root = document.querySelector(selector);
        if (!root) return { ok: false, error: \`Element not found: \${selector}\` };
        const fullText = String(root.innerText || root.textContent || "").trim();
        return {
          title: document.title,
          url: location.href,
          selector,
          text: fullText.slice(0, maxChars),
          totalChars: fullText.length,
          truncated: fullText.length > maxChars
        };
      })()`, true);
      this.refreshPageState(page);
      return this.pageResult(id, page, data);
    }
    if (action === "exec") {
      if (!command.code) {
        return failResult(id, "Missing code");
      }
      const source = String(command.code).trim();
      const isFunctionExpression = /^(?:(?:async\s+)?function\b|(?:async\s*)?(?:\([^]*?\)|[A-Za-z_$][\w$]*)\s*=>)/.test(source);
      const executableSource = isFunctionExpression ? `(${source})()` : source;
      const data = await page.view.webContents.executeJavaScript(executableSource, true);
      this.refreshPageState(page);
      return this.pageResult(id, page, data);
    }
    if (action === "tabs") {
      return this.handleTabs(command, page);
    }
    if (action === "screenshot") {
      const data = await this.captureScreenshot(page, command);
      return this.pageResult(id, page, await this.persistScreenshot(data, command));
    }
    if (action === "cookies") {
      return this.handleCookies(command);
    }
    if (action === "cdp") {
      return this.handleCdp(command, page);
    }
    if (action === "insert-text") {
      if (typeof command.text !== "string") {
        return failResult(id, "Missing text payload");
      }
      await page.view.webContents.insertText(command.text);
      return this.pageResult(id, page, { inserted: true });
    }
    if (action === "set-file-input") {
      return this.handleSetFileInput(command, page);
    }
    if (action === "frames") {
      return this.pageResult(id, page, []);
    }
    if (action === "network-capture-start") {
      return this.startNetworkCapture(command, page);
    }
    if (action === "network-capture-read") {
      return this.readNetworkCapture(command, page);
    }
    if (action === "wait-download") {
      return failResult(id, "Download waiting is not supported by the Cata internal browser bridge");
    }
    if (action === "bind") {
      return this.pageResult(id, page, { session: sessionName, url: page.url, title: page.title });
    }
    if (action === "close-window") {
      this.closeSession(sessionName);
      return { id, ok: true, data: { closed: true, session: sessionName } };
    }
    return failResult(id, `Unknown action: ${action}`);
  }

  // Screenshot that works even when the BrowserView is not attached to a window (the agent's default,
  // background-browsing case). capturePage() needs an on-screen compositing surface; when the view is
  // attached & painting (user opened the panel) it's the fastest path, so try it first, then fall back
  // to the CDP compositor which renders off-window.
  async persistScreenshot(base64, command = {}) {
    const format = String(command.format || "png").toLowerCase();
    const extension = format === "jpeg" || format === "jpg" ? "jpg" : "png";
    // Persist the screenshot and return a path instead of inline base64 so the HTTP response stays well
    // under the tool's 4MB cap. The catalyst-codex browser tool turns this savedPath into an image
    // turn item (shown in the conversation). Fall back to inline data if persistence is unavailable.
    if (!base64 || !this.screenshotDir) {
      return { data: base64 || "", format };
    }
    try {
      await mkdir(this.screenshotDir, { recursive: true });
      const filePath = path.join(this.screenshotDir, `screenshot-${randomUUID()}.${extension}`);
      await writeFile(filePath, Buffer.from(base64, "base64"));
      return { savedPath: filePath, format };
    } catch (error) {
      this.log(`screenshot persist failed: ${error?.message || error}`);
      // error-policy: best-effort screenshot persistence falls back to the complete inline image
      recordElectronBestEffortFailure("browser.screenshot.persist", error);
      return { data: base64, format };
    }
  }

  async captureScreenshot(page, command) {
    const view = page.view;
    const webContents = view.webContents;
    const format = String(command.format || "png").toLowerCase();
    const isJpeg = format === "jpeg" || format === "jpg";
    const quality = clampInteger(command.quality, 1, 100, 90);
    const win = this.mainWindowProvider?.();
    const isAttached = () =>
      !!(win && !win.isDestroyed?.() && win.getBrowserViews?.().includes(view));

    // The agent's navigate auto-opens the browser panel, which attaches THIS view and sizes it through
    // the panel's own ResizeObserver. Wait briefly for that attach, then capture the real on-screen
    // surface at its correct size. We deliberately do NOT attach/resize the view here: doing so raced
    // with the panel's bounds management (a temp setBounds to full-window width + removeBrowserView),
    // which left the visible page rendered at the wrong width — that was the "比例不对" bug.
    for (let i = 0; i < 16 && !isAttached(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150)); // up to ~2.4s for the panel to attach
    }

    if (isAttached()) {
      // A freshly attached view may not have produced its first composited frame yet, so capturePage
      // can return an empty image on the first try. Retry briefly on the fast, non-distorting path.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const image = await Promise.race([
          (async () => webContents.capturePage())().catch((error) => {
            // error-policy: best-effort fast capture retries before the authoritative CDP fallback
            recordElectronBestEffortFailure("browser.capture.surface", error);
            return null;
          }),
          new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        if (image && !image.isEmpty?.()) {
          return isJpeg
            ? image.toJPEG(quality).toString("base64")
            : image.toPNG().toString("base64");
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    // Panel never attached (user closed the browser tab, or auto-open was suppressed). Capture
    // headlessly via CDP with a synthetic viewport — this path never touches any visible bounds.
    return await this.captureViaCdp(webContents, { isJpeg, quality, forceViewport: true });
  }

  async captureViaCdp(webContents, { isJpeg, quality, forceViewport }) {
    const debug = webContents.debugger;
    let attachedHere = false;
    if (!debug.isAttached()) {
      debug.attach("1.3");
      attachedHere = true;
    }
    let overrode = false;
    try {
      if (forceViewport) {
        // Give a never-painted (unattached) page a surface to render into. Never do this for a visible
        // view — it would resize the page the user is looking at.
        await debug
          .sendCommand("Emulation.setDeviceMetricsOverride", {
            width: 1280,
            height: 800,
            deviceScaleFactor: 1,
            mobile: false,
          })
          .then(() => {
            overrode = true;
          })
          .catch((error) => {
            // error-policy: best-effort viewport override leaves the authoritative screenshot attempt available
            recordElectronBestEffortFailure("browser.capture.viewport", error);
          });
      }
      const result = await debug.sendCommand("Page.captureScreenshot", {
        format: isJpeg ? "jpeg" : "png",
        ...(isJpeg ? { quality } : {}),
        fromSurface: true,
      });
      return String(result?.data || "");
    } finally {
      // Always clear the override we set (in finally so it runs even if capture throws) — a leaked
      // override would corrupt the next visible render.
      if (overrode) {
        await debug.sendCommand("Emulation.clearDeviceMetricsOverride").catch((error) => {
          // error-policy: best-effort viewport cleanup cannot replace the screenshot result
          recordElectronBestEffortFailure("browser.capture.viewport-clear", error);
        });
      }
      if (attachedHere) {
        try {
          debug.detach();
        } catch (error) {
          // error-policy: best-effort debugger detach cannot replace the screenshot result
          recordElectronBestEffortFailure("browser.capture.debug-detach", error);
        }
      }
    }
  }

  async handleTabs(command, activePage) {
    const op = String(command.op || "");
    const root = activePage.ownerSession;
    if (op === "list") {
      return {
        id: command.id,
        ok: true,
        data: this.pagesForRoot(root).map((entry, index) => ({
          index,
          page: entry.pageId,
          url: entry.url,
          title: entry.title,
          active: entry.session === this.selectedByOwner.get(root),
        })),
      };
    }
    if (op === "new") {
      const sessionName = `${root}:tab:${randomUUID()}`;
      const page = this.ensurePage(sessionName, {
        ownerSession: root,
        source: "agent",
        windowMode: command.windowMode,
        surface: command.surface,
      });
      this.selectPage(page);
      if (command.url && isHttpUrl(command.url)) {
        await this.navigatePage(page, String(command.url), { attachWhenVisible: false });
      }
      this.emitActivity({
        action: "tabs",
        session: page.session,
        page: page.pageId,
        url: page.url,
        title: page.title,
        surface: page.surface,
        windowMode: page.windowMode,
      });
      return this.pageResult(command.id, page, { url: page.url });
    }
    if (op === "select") {
      const page = this.resolvePageForCommand(command, activePage);
      updatePageMetadata(page, {
        source: "agent",
        windowMode: command.windowMode,
        surface: command.surface,
      });
      this.selectPage(page);
      this.emitActivity({
        action: "tabs",
        session: page.session,
        page: page.pageId,
        url: page.url,
        title: page.title,
        surface: page.surface,
        windowMode: page.windowMode,
      });
      return this.pageResult(command.id, page, { selected: true });
    }
    if (op === "close") {
      const page = this.resolvePageForCommand(command, activePage);
      const closedPage = page.pageId;
      this.closeSession(page.session);
      this.emitActivity({ action: "tabs", session: root });
      return { id: command.id, ok: true, data: { closed: closedPage } };
    }
    return failResult(command.id, `Unknown tabs op: ${op}`);
  }

  async handleCookies(command) {
    if (!command.domain && !command.url) {
      return failResult(command.id, "Cookie scope required: provide domain or url to avoid dumping all cookies");
    }
    const details = {};
    if (command.domain) {
      details.domain = String(command.domain);
    }
    if (command.url) {
      details.url = String(command.url);
    }
    const cookies = await this.electronSession.cookies.get(details);
    return {
      id: command.id,
      ok: true,
      data: cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        expirationDate: cookie.expirationDate,
      })),
    };
  }

  async handleCdp(command, page) {
    const method = String(command.cdpMethod || "");
    if (!method) {
      return failResult(command.id, "Missing cdpMethod");
    }
    const dbg = page.view.webContents.debugger;
    try {
      if (!dbg.isAttached()) {
        dbg.attach("1.3");
      }
      const { sessionId: _sessionId, targetUrl: _targetUrl, ...cdpParams } = command.cdpParams || {};
      const data = await dbg.sendCommand(method, cdpParams);
      this.refreshPageState(page);
      return this.pageResult(command.id, page, data);
    } catch (error) {
      return failResult(command.id, error?.message || String(error));
    }
  }

  async startNetworkCapture(command, page) {
    const result = await this.networkCapture.start(page, command.pattern);
    return result.ok
      ? this.pageResult(command.id, page, result.data)
      : failResult(command.id, result.error);
  }

  async readNetworkCapture(command, page) {
    const result = await this.networkCapture.read(page);
    return result.ok
      ? this.pageResult(command.id, page, result.data)
      : failResult(command.id, result.error);
  }

  async handleSetFileInput(command, page) {
    if (!Array.isArray(command.files) || command.files.length === 0) {
      return failResult(command.id, "Missing or empty files array");
    }
    const selector = String(command.selector || 'input[type="file"]').trim();
    const dbg = page.view.webContents.debugger;
    try {
      if (!dbg.isAttached()) {
        dbg.attach("1.3");
      }
      const document = await dbg.sendCommand("DOM.getDocument", { depth: -1, pierce: true });
      const query = await dbg.sendCommand("DOM.querySelector", {
        nodeId: document.root.nodeId,
        selector,
      });
      if (!query.nodeId) {
        return failResult(command.id, `File input not found: ${selector}`);
      }
      await dbg.sendCommand("DOM.setFileInputFiles", {
        nodeId: query.nodeId,
        files: command.files.map((file) => String(file)),
      });
      return this.pageResult(command.id, page, { count: command.files.length });
    } catch (error) {
      return failResult(command.id, error?.message || String(error));
    }
  }

  ownerForSession(session) {
    const normalized = normalizeSessionName(session);
    return this.sessions.get(normalized)?.ownerSession || normalized;
  }

  selectedPage(session, create = false) {
    const normalized = normalizeSessionName(session);
    const direct = this.sessions.get(normalized);
    if (direct && direct.ownerSession !== normalized) return direct;
    const selected = this.sessions.get(this.selectedByOwner.get(normalized));
    return selected || direct || (create ? this.ensurePage(normalized) : null);
  }

  selectPage(page) {
    this.selectedByOwner.set(page.ownerSession, page.session);
    this.activeSession = page.session;
  }

  resolvePageForCommand(command, fallbackPage) {
    return this.resolvePageForAction(command, fallbackPage.ownerSession);
  }

  resolvePageForAction(command, sessionName) {
    const owner = this.ownerForSession(sessionName);
    if (command.page) {
      return this.pagesForRoot(owner).find((entry) => entry.pageId === command.page) || null;
    }
    if (command.index != null) return this.pagesForRoot(owner)[Number(command.index)] || null;
    return this.selectedPage(sessionName, true);
  }

  pagesForRoot(ownerSession) {
    const owner = this.ownerForSession(ownerSession);
    return [...this.sessions.values()].filter((entry) => entry.ownerSession === owner);
  }

  async tabs(options) {
    const owner = this.ownerForSession(options.session);
    const result = await this.dispatchCommand({ ...options, action: "tabs" });
    return { ...this.status(owner), ...(result.ok ? {} : { ok: false, error: result.error }) };
  }

  ensurePage(sessionName, metadata = {}) {
    if (!this.BrowserViewClass || !this.electronSession) {
      throw new Error("Electron BrowserView runtime is unavailable for the Cata internal browser bridge.");
    }
    const session = normalizeSessionName(sessionName);
    let page = this.sessions.get(session);
    if (page) {
      updatePageMetadata(page, metadata);
      return page;
    }
    const view = new this.BrowserViewClass({
      webPreferences: {
        session: this.electronSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.backgroundWindow?.addBrowserView(view);
    view.setBackgroundColor?.("#ffffff");
    view.setBounds?.({ x: 0, y: 0, width: 1280, height: 800 });
    page = {
      session,
      ownerSession: metadata.ownerSession || session,
      pageId: `catalyst:${Buffer.from(session).toString("base64url")}`,
      view,
      url: "",
      title: "",
      surface: inferBrowserSurface({ session, source: metadata.source, windowMode: metadata.windowMode, surface: metadata.surface }),
      windowMode: normalizeWindowMode(metadata.windowMode),
      networkCapture: createNetworkCaptureState(),
    };
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) {
        void this.handleTabs({ op: "new", url }, page).catch((error) => {
          recordElectronBestEffortFailure("browser.popup.create", error);
        });
      }
      return { action: "deny" };
    });
    view.webContents.on("page-title-updated", (_event, title) => {
      page.title = String(title || "");
      this.emitActivity({
        action: "title",
        session,
        page: page.pageId,
        title: page.title,
        url: page.url,
        surface: page.surface,
        windowMode: page.windowMode,
      });
    });
    view.webContents.on("did-navigate", (_event, url) => {
      page.url = String(url || "");
      page.title = view.webContents.getTitle() || page.title;
      // setZoomFactor resets to 1 on every cross-document navigation — reapply the session's chosen zoom.
      const zoom = this.zoomBySession.get(page.session);
      if (zoom != null) {
        try {
          view.webContents.setZoomFactor(zoom);
        } catch (error) {
          // error-policy: best-effort navigation zoom leaves the navigated page authoritative
          recordElectronBestEffortFailure("browser.navigation.zoom", error);
        }
      }
      this.emitActivity({
        action: "navigate",
        source: "page",
        session,
        page: page.pageId,
        title: page.title,
        url: page.url,
        surface: page.surface,
        windowMode: page.windowMode,
      });
    });
    view.webContents.on("did-navigate-in-page", (_event, url) => {
      page.url = String(url || "");
      page.title = view.webContents.getTitle() || page.title;
      this.emitActivity({
        action: "navigate",
        source: "page",
        session,
        page: page.pageId,
        title: page.title,
        url: page.url,
        surface: page.surface,
        windowMode: page.windowMode,
      });
    });
    this.sessions.set(session, page);
    if (!metadata.deferAttach) {
      let announced = false;
      const announce = () => {
        if (announced || this.sessions.get(session) !== page) return;
        announced = true;
        this.pageEvents.emit("change", { type: "created", page });
      };
      view.webContents.on("did-finish-load", announce);
      void view.webContents.loadURL(BLANK_PAGE).then(announce).catch((error) => {
        // An immediate user navigation can supersede initial about:blank; did-finish-load announces that page.
        if (error?.code !== "ERR_ABORTED") recordElectronBestEffortFailure("browser.page.initialize", error);
      });
    }
    if (!this.selectedByOwner.has(page.ownerSession)) this.selectedByOwner.set(page.ownerSession, session);
    return page;
  }

  async navigatePage(page, url, options = {}) {
    this.activeSession = page.session;
    const timedOut = await loadUrlWithTimeout(page.view.webContents, url, NAVIGATION_TIMEOUT_MS);
    this.refreshPageState(page);
    this.emitActivity({
      action: "navigate",
      source: "page",
      session: page.session,
      page: page.pageId,
      url: page.url,
      title: page.title,
      surface: page.surface,
      windowMode: page.windowMode,
    });
    return timedOut;
  }

  refreshPageState(page) {
    try {
      page.url = page.view.webContents.getURL() || page.url || BLANK_PAGE;
      page.title = page.view.webContents.getTitle() || page.title || "";
    } catch (error) {
      // error-policy: best-effort cached page metadata remains usable when the guest is closing
      recordElectronBestEffortFailure("browser.page.refresh", error);
    }
  }

  pageResult(id, page, data) {
    this.refreshPageState(page);
    return {
      id,
      ok: true,
      data,
      page: page.pageId,
      session: page.session,
      surface: page.surface,
      window_mode: page.windowMode || "",
    };
  }

  closeSession(sessionName) {
    const session = normalizeSessionName(sessionName);
    const root = this.ownerForSession(session);
    const page = this.sessions.get(session);
    if (!page) {
      return;
    }
    this.visibleSurface.close(session);
    this.networkCapture.close(page);
    this.pageEvents.emit("change", { type: "closed", page });
    closePage(page);
    this.sessions.delete(session);
    this.zoomBySession.delete(session);
    if (this.selectedByOwner.get(root) === session) {
      const replacement = this.pagesForRoot(root)[0];
      if (replacement) this.selectedByOwner.set(root, replacement.session);
      else this.selectedByOwner.delete(root);
      if (this.activeSession === session) this.activeSession = replacement?.session || root;
    }
  }

  emitActivity(payload = {}) {
    if (this.disposed) return;
    const event = {
      profile: this.contextId,
      ownerSession: this.ownerForSession(payload.session || this.activeSession),
      session: payload.session || this.activeSession,
      page: payload.page || this.sessions.get(payload.session || this.activeSession)?.pageId || "",
      action: payload.action || "",
      source: payload.source || "",
      url: payload.url || this.sessions.get(payload.session || this.activeSession)?.url || "",
      title: payload.title || this.sessions.get(payload.session || this.activeSession)?.title || "",
      surface: payload.surface || this.sessions.get(payload.session || this.activeSession)?.surface || "",
      window_mode: payload.windowMode || payload.window_mode || this.sessions.get(payload.session || this.activeSession)?.windowMode || "",
      connected: !this.disposed && Boolean(this.BrowserViewClass && this.electronSession),
    };
    this.notify(event);
  }
}

function serializePageEntry(entry = {}, { activeSession = "" } = {}) {
  return {
    session: entry.session,
    page: entry.pageId,
    url: entry.url || "",
    title: entry.title || "",
    surface: entry.surface || inferBrowserSurface({ session: entry.session, source: "user" }),
    window_mode: entry.windowMode || "",
    active: entry.session === activeSession,
  };
}

function updatePageMetadata(page = {}, metadata = {}) {
  if (!page || typeof page !== "object") {
    return;
  }
  const windowMode = normalizeWindowMode(metadata.windowMode || metadata.window_mode);
  if (windowMode) {
    page.windowMode = windowMode;
  }
  const surface = normalizeBrowserSurface(metadata.surface);
  if (surface) {
    page.surface = surface;
    return;
  }
  if (!page.surface || metadata.source === "agent" || windowMode) {
    page.surface = inferBrowserSurface({
      session: page.session,
      source: metadata.source,
      windowMode: windowMode || page.windowMode,
      surface: metadata.source === "agent" ? "" : page.surface,
    });
  }
}

function normalizeBrowserSurface(value = "") {
  const surface = String(value || "").trim();
  return BROWSER_SURFACES.has(surface) ? surface : "";
}

function inferBrowserSurface({ session = "", source = "", windowMode = "", surface = "" } = {}) {
  const explicit = normalizeBrowserSurface(surface);
  if (explicit) {
    return explicit;
  }
  const mode = normalizeWindowMode(windowMode);
  const sid = normalizeSessionName(session);
  if (String(source || "") === "agent") {
    return mode === "background" ? "agent-background" : "agent-fronted";
  }
  if (sid.startsWith("artifact-")) {
    return "artifact-preview";
  }
  return "user-browser";
}

function normalizeWindowMode(value = "") {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "foreground" || mode === "background" ? mode : "";
}

function normalizeSessionName(value = "") {
  const session = String(value || "").trim();
  return session || "catalyst-browser";
}

function failResult(id, error, errorCode = "") {
  return { id, ok: false, error, ...(errorCode ? { errorCode } : {}) };
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

async function loadUrlWithTimeout(webContents, url, timeoutMs) {
  let timer = null;
  let timedOut = false;
  try {
    await Promise.race([
      webContents.loadURL(url),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (!timedOut) throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return timedOut;
}

function waitForNavigationIdle(webContents, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      webContents.off?.("did-finish-load", finish);
      webContents.off?.("did-fail-load", finish);
      webContents.off?.("did-stop-loading", finish);
    };
    const timer = setTimeout(finish, timeoutMs);
    webContents.once?.("did-finish-load", finish);
    webContents.once?.("did-fail-load", finish);
    webContents.once?.("did-stop-loading", finish);
  });
}

function closePage(page) {
  try {
    if (page.networkCapture?.listener) {
      page.view.webContents.debugger.removeListener("message", page.networkCapture.listener);
    }
  } catch (error) {
    // error-policy: best-effort listener cleanup cannot change the closed page state
    recordElectronBestEffortFailure("browser.page.listener-cleanup", error);
  }
  try {
    page.view.webContents.close();
  } catch (error) {
    // error-policy: best-effort guest close cannot change removal from Browser session state
    recordElectronBestEffortFailure("browser.page.close", error);
  }
}
