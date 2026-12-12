import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createScopedCdp } from "./scoped-cdp.mjs";
import { installBrowserClient } from "./browser-client.mjs";

const CHAIN = new Set([
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByTestId",
  "getByAltText",
  "getByTitle",
  "locator",
  "frameLocator",
  "filter",
  "first",
  "last",
  "nth",
]);
const ACTIONS = new Set([
  "click",
  "dblclick",
  "fill",
  "press",
  "check",
  "uncheck",
  "setChecked",
  "selectOption",
  "hover",
  "focus",
  "count",
  "innerText",
  "textContent",
  "allTextContents",
  "getAttribute",
  "inputValue",
  "isVisible",
  "isEnabled",
  "isChecked",
  "waitFor",
  "scrollIntoViewIfNeeded",
]);
const TEXT_LIMIT = 200_000;

export function createBrowserUseHost({
  host,
  BrowserWindow,
  ipcMain,
  session,
}) {
  const owners = new Map();
  const senders = new Map();
  const queues = new Map();
  let stopped = false;
  const requireSender = (event) => {
    const state = senders.get(event.sender.id);
    if (
      !state ||
      !state.running ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error("Browser REPL session is not active.");
    return state;
  };
  ipcMain.handle("cata-browser-repl:call", (event, request) =>
    dispatch(requireSender(event), request),
  );
  const onOutput = (event, value) => {
    const state = senders.get(event.sender.id);
    if (!state?.running || event.senderFrame !== event.sender.mainFrame) return;
    const item =
      value?.type === "text" && typeof value.text === "string"
        ? { type: "text", text: value.text }
        : value?.type === "image" &&
            typeof value.data === "string" &&
            value.mimeType === "image/png"
          ? { type: "image", mimeType: "image/png", data: value.data }
          : null;
    if (!item) return;
    state.outputBytes += (item.text || item.data || "").length;
    if (state.outputBytes <= 12 * 1024 * 1024) state.output.push(item);
    else if (!state.truncated) {
      state.truncated = true;
      state.output.push({ type: "text", text: "Output limit reached." });
    }
  };
  ipcMain.on("cata-browser-repl:output", onOutput);
  async function create(owner) {
    const endpoint = await createScopedCdp(host, owner);
    let connection;
    let window;
    let senderId;
    try {
      connection = await chromium.connectOverCDP(endpoint.url, {
        noDefaults: true,
        timeout: 10_000,
      });
      const context = connection.contexts()[0];
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(20_000);
      const replSession = session.fromPartition(
        `cata-browser-repl-${randomUUID()}`,
      );
      replSession.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !details.url.startsWith("data:text/html,") }),
      );
      window = new BrowserWindow({
        show: false,
        webPreferences: {
          session: replSession,
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
          preload: fileURLToPath(
            new URL("./browser-repl-preload.cjs", import.meta.url),
          ),
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      const state = {
        owner,
        endpoint,
        connection,
        context,
        window,
        senderId: window.webContents.id,
        output: [],
        outputBytes: 0,
        running: false,
        nodes: new Map(),
        dialogs: new Map(),
      };
      const observe = (page) =>
        page.on("dialog", (dialog) => state.dialogs.set(page, dialog));
      context.pages().forEach(observe);
      context.on("page", observe);
      senderId = state.senderId;
      senders.set(senderId, state);
      await window.loadURL(
        'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27; script-src %27unsafe-eval%27">',
      );
      await window.webContents.executeJavaScript(
        `(${installBrowserClient.toString()})(cataBrowserBridge.call, cataBrowserBridge.output)`,
      );
      if (stopped)
        throw new Error("Browser host stopped during initialization.");
      window.webContents.debugger.attach("1.3");
      owners.set(owner, state);
      return state;
    } catch (error) {
      senders.delete(senderId);
      window?.destroy();
      await connection?.close();
      await endpoint.close();
      throw error;
    }
  }
  function dispose(state) {
    if (state.disposal) return state.disposal;
    if (owners.get(state.owner) === state) owners.delete(state.owner);
    senders.delete(state.senderId);
    state.running = false;
    state.disposal = (async () => {
      state.window.destroy();
      try {
        await state.connection.close();
      } finally {
        await state.endpoint.close();
      }
    })();
    return state.disposal;
  }
  async function pageFor(state, id) {
    const deadline = Date.now() + 5000;
    do {
      if (!host.pagesForRoot(state.owner).some((page) => page.pageId === id))
        throw new Error(
          "Tab not found in this task. Call browser.tabs.list().",
        );
      for (const page of state.context.pages()) {
        const cdp = await state.context.newCDPSession(page);
        try {
          if (
            (await cdp.send("Target.getTargetInfo")).targetInfo.targetId === id
          )
            return page;
        } finally {
          await cdp.detach();
        }
      }
      // Native UI creation returns before Playwright's asynchronous target attachment completes.
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (state.running && Date.now() < deadline);
    throw new Error("Tab attachment timed out.");
  }
  async function dispatch(state, request) {
    const { method, id } = request;
    if (method === "browser.nameSession") {
      state.name = String(request.name).slice(0, 120);
      return;
    }
    const entries = () =>
      host
        .pagesForRoot(state.owner)
        .map((page) => ({ id: page.pageId, title: page.title, url: page.url }));
    if (method === "tabs.list") return entries();
    if (method === "tabs.selected")
      return (
        entries().find(
          (page) => page.id === host.selectedPage(state.owner)?.pageId,
        ) || null
      );
    if (method === "tabs.new") {
      const page = await state.context.newPage();
      const cdp = await state.context.newCDPSession(page);
      try {
        const id = (await cdp.send("Target.getTargetInfo")).targetInfo.targetId;
        await host.tabs({ session: state.owner, op: "select", page: id });
        return { id };
      } finally {
        await cdp.detach();
      }
    }
    if (method === "tabs.select")
      return host.tabs({ session: state.owner, op: "select", page: id });
    const page = await pageFor(state, id);
    if (method === "tabs.get") return { id };
    const args = decode(request.args || []);
    if (method === "locator") {
      if (
        !ACTIONS.has(request.action) ||
        !Array.isArray(request.steps) ||
        request.steps.length > 32
      )
        throw new Error("Unsupported locator operation.");
      let target = page;
      for (const step of request.steps) {
        if (!CHAIN.has(step.name)) throw new Error("Unsupported locator.");
        target = target[step.name](...decode(step.args));
      }
      if (target === page)
        throw new Error("Choose a locator before performing an action.");
      const result = await target[request.action](...args);
      return bounded(result);
    }
    if (method === "tab.goto") {
      if (!/^https?:\/\//i.test(args[0]) && args[0] !== "about:blank")
        throw new Error("Only HTTP(S) and about:blank URLs are supported.");
      await host.tabs({ session: state.owner, op: "select", page: id });
      emitAgentNavigation(host, state.owner, id);
      await page.goto(args[0]);
      return;
    }
    if (method === "tab.back") {
      await host.tabs({ session: state.owner, op: "select", page: id });
      emitAgentNavigation(host, state.owner, id);
      await page.goBack();
      return;
    }
    if (method === "tab.forward") {
      await host.tabs({ session: state.owner, op: "select", page: id });
      emitAgentNavigation(host, state.owner, id);
      await page.goForward();
      return;
    }
    if (method === "tab.reload") {
      await host.tabs({ session: state.owner, op: "select", page: id });
      emitAgentNavigation(host, state.owner, id);
      await page.reload();
      return;
    }
    if (method === "tab.close") {
      await page.close();
      host.emitActivity({ action: "tabs", session: state.owner });
      return;
    }
    if (method === "tab.title") return page.title();
    if (method === "tab.url") return page.url();
    if (method === "tab.screenshot")
      return {
        data: (
          await page.screenshot({
            type: "png",
            fullPage: Boolean(args[0]?.fullPage),
            ...(args[0]?.clip ? { clip: args[0].clip } : {}),
          })
        ).toString("base64"),
      };
    if (method === "tab.domSnapshot") {
      const frames = [];
      for (const frame of page.frames())
        frames.push(
          `${frame === page.mainFrame() ? "" : `iframe ${frame.url()}\n`}${await frame.locator("body").ariaSnapshot()}`,
        );
      return bounded(frames.join("\n"));
    }
    if (method === "tab.waitForLoadState") {
      const options = args[0] || {};
      await page.waitForLoadState(
        typeof options === "string" ? options : options.state,
        typeof options === "string" ? args[1] : options,
      );
      return;
    }
    if (method === "tab.waitForURL") {
      await page.waitForURL(...args);
      return;
    }
    if (method === "tab.expectNavigation") {
      const options = args[0] || {};
      if (options.url) await page.waitForURL(options.url, options);
      else
        await page.waitForEvent("framenavigated", {
          predicate: (frame) => frame === page.mainFrame(),
          timeout: options.timeout,
        });
      return;
    }
    if (method === "tab.getJsDialog") {
      const dialog = state.dialogs.get(page);
      return dialog
        ? {
            type: dialog.type(),
            message: dialog.message(),
            defaultValue: dialog.defaultValue(),
          }
        : null;
    }
    if (method === "dialog.accept" || method === "dialog.dismiss") {
      const dialog = state.dialogs.get(page);
      if (!dialog) throw new Error("No dialog is open.");
      if (method === "dialog.accept") await dialog.accept(args[0]);
      else await dialog.dismiss();
      state.dialogs.delete(page);
      return;
    }
    if (method === "tab.markDeliverable" || method === "tab.markHandoff") {
      const entry = host
        .pagesForRoot(state.owner)
        .find((entry) => entry.pageId === id);
      entry.retention = method.slice(4);
      return;
    }
    if (method === "tab.evaluate") {
      const fn = request.args?.[0]?.$function;
      const expression = fn
        ? `(${fn})(${JSON.stringify(args[1]) ?? "undefined"})`
        : String(args[0]);
      const cdp = await state.context.newCDPSession(page);
      try {
        const result = await cdp.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          throwOnSideEffect: true,
          timeout: 5000,
        });
        if (result.exceptionDetails)
          throw new Error(
            result.exceptionDetails.exception?.description ||
              "Evaluation failed. evaluate is read-only; use locators or cua for actions.",
          );
        return bounded(result.result.value);
      } finally {
        await cdp.detach();
      }
    }
    const input = request.params || {};
    if (method === "dom.get_visible_dom") {
      const previous = state.nodes.get(id);
      if (previous)
        await Promise.allSettled(
          [...previous.values()].map((handle) => handle.dispose()),
        );
      const nodes = new Map();
      state.nodes.set(id, nodes);
      const result = [];
      for (const frame of page.frames()) {
        const handles = await frame
          .locator(
            'a,button,input,textarea,select,[role],[contenteditable="true"],[tabindex]',
          )
          .elementHandles();
        for (const handle of handles) {
          if (result.length >= 500 || !(await handle.isVisible())) {
            await handle.dispose();
            continue;
          }
          const node_id = randomUUID();
          nodes.set(node_id, handle);
          const details = await handle.evaluate((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role"),
            text: (
              element.getAttribute("aria-label") ||
              element.innerText ||
              element.getAttribute("placeholder") ||
              ""
            ).slice(0, 500),
          }));
          result.push({ node_id, ...details });
        }
      }
      return { nodes: result };
    }
    if (method === "dom.click" || method === "dom.double_click") {
      const handle = state.nodes.get(id)?.get(input.node_id);
      if (!handle)
        throw new Error("Read get_visible_dom() before using a node ID.");
      if (method === "dom.click") await handle.click();
      else await handle.dblclick();
      return;
    }
    if (method === "dom.type") {
      await page.keyboard.insertText(input.text);
      return;
    }
    if (method === "dom.keypress") {
      await page.keyboard.press(input.keys.map(keyName).join("+"));
      return;
    }
    if (method === "dom.scroll") {
      if (input.node_id) {
        const handle = state.nodes.get(id)?.get(input.node_id);
        if (!handle) throw new Error("Unknown DOM node.");
        await handle.hover();
      }
      await page.mouse.wheel(input.x || 0, input.y || 0);
      return;
    }
    if (method === "cua.click" || method === "cua.double_click") {
      await withKeys(page, input.keypress, () =>
        page.mouse.click(input.x, input.y, {
          button:
            { 1: "left", 2: "middle", 3: "right" }[input.button] ||
            input.button ||
            "left",
          clickCount: method === "cua.double_click" ? 2 : 1,
        }),
      );
      return;
    }
    if (method === "cua.move") {
      await page.mouse.move(input.x, input.y);
      return;
    }
    if (method === "cua.type") {
      await page.keyboard.insertText(input.text);
      return;
    }
    if (method === "cua.keypress") {
      await page.keyboard.press(
        Array.isArray(input.keys)
          ? input.keys.map(keyName).join("+")
          : input.key,
      );
      return;
    }
    if (method === "cua.scroll") {
      if (Number.isFinite(input.x) && Number.isFinite(input.y))
        await page.mouse.move(input.x, input.y);
      await withKeys(page, input.keypress, () =>
        page.mouse.wheel(
          input.scrollX ?? input.deltaX ?? 0,
          input.scrollY ?? input.deltaY ?? 0,
        ),
      );
      return;
    }
    if (method === "cua.drag") {
      const points = input.path;
      if (!Array.isArray(points) || points.length < 2)
        throw new Error("drag requires a path of at least two {x,y} points.");
      await page.mouse.move(points[0].x, points[0].y);
      await page.mouse.down();
      try {
        for (const point of points.slice(1))
          await page.mouse.move(point.x, point.y);
      } finally {
        await page.mouse.up();
      }
      return;
    }
    throw new Error(`Unsupported browser method: ${method}`);
  }
  return {
    dispatch(command) {
      const owner = command.session;
      if (
        stopped ||
        typeof owner !== "string" ||
        !/^catalyst-agent-browser:[a-zA-Z0-9_-]+$/.test(owner)
      )
        return Promise.reject(
          new Error("A Runtime thread identity is required."),
        );
      const previous = queues.get(owner) || Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(async () => {
          if (stopped) throw new Error("Browser host stopped.");
          if (command.action === "browser-use-reset") {
            if (owners.has(owner)) await dispose(owners.get(owner));
            return {
              content: [
                {
                  type: "text",
                  text: "Browser JavaScript session reset. Tabs are preserved.",
                },
              ],
            };
          }
          const state = owners.get(owner) || (await create(owner));
          state.output = [];
          state.outputBytes = 0;
          state.truncated = false;
          state.running = true;
          let timer;
          try {
            const result = await Promise.race([
              state.window.webContents.debugger.sendCommand(
                "Runtime.evaluate",
                {
                  expression: String(command.code),
                  awaitPromise: true,
                  replMode: true,
                  returnByValue: true,
                  timeout: 30_000,
                },
              ),
              new Promise((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error("Browser JavaScript timed out; session reset."),
                    ),
                  30_000,
                );
              }),
            ]);
            // Flush IPC output queued during evaluation before returning the tool result.
            await new Promise((resolve) => setImmediate(resolve));
            if (result.exceptionDetails)
              return {
                isError: true,
                content: [
                  ...state.output,
                  {
                    type: "text",
                    text:
                      result.exceptionDetails.exception?.description ||
                      "Browser JavaScript failed.",
                  },
                ],
              };
            if (!state.output.length && result.result.value !== undefined)
              state.output.push({
                type: "text",
                text: JSON.stringify(result.result.value).slice(0, TEXT_LIMIT),
              });
            return {
              content: state.output.length
                ? state.output
                : [{ type: "text", text: "Completed." }],
            };
          } catch (error) {
            await dispose(state);
            return {
              isError: true,
              content: [{ type: "text", text: String(error.message) }],
            };
          } finally {
            clearTimeout(timer);
            state.running = false;
          }
        });
      queues.set(owner, next);
      void next
        .finally(() => {
          if (queues.get(owner) === next) queues.delete(owner);
        })
        .catch(() => {});
      return next;
    },
    async stop() {
      stopped = true;
      ipcMain.removeHandler("cata-browser-repl:call");
      ipcMain.off("cata-browser-repl:output", onOutput);
      await Promise.allSettled([...owners.values()].map(dispose));
    },
  };
}

function emitAgentNavigation(host, owner, pageId) {
  const page = host
    .pagesForRoot(owner)
    .find((entry) => entry.pageId === pageId);
  if (!page) return;
  host.emitActivity({
    action: "navigate",
    source: "agent",
    session: page.session,
    page: page.pageId,
    url: page.url,
    title: page.title,
    surface: page.surface,
    windowMode: page.windowMode,
  });
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    if (typeof value.$regex === "string")
      return new RegExp(value.$regex, value.flags);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key === "timeoutMs" ? "timeout" : key,
        decode(item),
      ]),
    );
  }
  return value;
}
function bounded(value) {
  return typeof value === "string" ? value.slice(0, TEXT_LIMIT) : value;
}

function keyName(key) {
  return (
    {
      CMD: "Meta",
      META: "Meta",
      CTRL: "Control",
      ALT: "Alt",
      SHIFT: "Shift",
      ENTER: "Enter",
      TAB: "Tab",
      ESC: "Escape",
      BACKSPACE: "Backspace",
      ARROWUP: "ArrowUp",
      ARROWDOWN: "ArrowDown",
      ARROWLEFT: "ArrowLeft",
      ARROWRIGHT: "ArrowRight",
    }[key] || key
  );
}

async function withKeys(page, keys = [], action) {
  const held = [];
  try {
    for (const key of keys || []) {
      const name = keyName(key);
      await page.keyboard.down(name);
      held.push(name);
    }
    return await action();
  } finally {
    for (const key of held.reverse()) await page.keyboard.up(key);
  }
}
