// Isolated GUI acceptance harness. It never starts the Workbench or a model.
// Commands drive Chromium input events; edits and saves go through the real editor UI.
import { app, BrowserWindow, ipcMain } from "electron";
import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { loadCataOfficeEditors } from "../../apps/desktop/electron/cata-office/editor-runtime-loader.mjs";
import { createCataOfficeEditorHost } from "../../apps/desktop/electron/cata-office/editor-host.mjs";
import { createCataOfficeEditorFileSessions } from "../../apps/desktop/electron/cata-office/editor-file-session.mjs";
import { registerCataOfficeEditorIpc } from "../../apps/desktop/electron/cata-office/editor-ipc.mjs";

const [
  kind,
  source,
  output,
  layoutPath = "target/finance-office-gui/layout.json",
  previewMode,
] = process.argv.slice(2);
assert(["docs", "sheets", "slides"].includes(kind));
assert(previewMode === undefined || previewMode === "read-only");
assert(source && output);
mkdirSync(output, { recursive: true });
const evidence = realpathSync(output);
const scratch = realpathSync(
  mkdtempSync(path.join(tmpdir(), "cata-office-gui-")),
);
const userData = path.join(scratch, "user-data");
mkdirSync(userData);
const file = path.join(scratch, path.basename(source));
copyFileSync(source, file);
const hash = (input) => createHash("sha256").update(input).digest("hex");
const report = {
  scope: "isolated embedded Office GUI edit/save/reopen",
  kind,
  readOnly: previewMode === "read-only",
  startedAt: new Date().toISOString(),
  nonce: randomUUID(),
  sourceDigest: hash(readFileSync(source)),
  scratch,
  userData,
  pid: process.pid,
  saves: [],
  opens: [],
  commands: [],
  errors: [],
  warnings: [],
  requests: [],
  screenshots: [],
};
writeFileSync(
  path.join(scratch, "owner.json"),
  JSON.stringify({
    purpose: report.scope,
    nonce: report.nonce,
    pid: process.pid,
  }),
);
app.setPath("userData", userData);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
let host, win, lease, guest;
function persist() {
  writeFileSync(
    path.join(evidence, `${kind}-report.json`),
    JSON.stringify(report, null, 2),
  );
}
function emit(value) {
  console.log("GUI_RESULT " + JSON.stringify(value));
}
async function evaluate(expression) {
  return guest.executeJavaScript(expression);
}
async function open() {
  lease = previewMode === "read-only"
    ? await host.open(file, { readOnly: true, expectedDigest: report.sourceDigest })
    : await host.open(file);
  await host.show(lease.id, { x: 0, y: 0, width: 1200, height: 820 });
  guest = win.contentView.children[0].webContents;
  const rendererId = guest.id;
  guest.on("console-message", ({ level, message }) => {
    if (level === "warning" || level === "error")
      (level === "warning" ? report.warnings : report.errors).push(
        message.slice(0, 2000),
      );
  });
  guest.on("did-fail-load", (_event, code, description) =>
    report.errors.push({ code, description }),
  );
  guest.debugger.attach("1.3");
  await guest.debugger.sendCommand("Network.enable");
  guest.debugger.on("message", (_event, method, params) => {
    if (method === "Runtime.exceptionThrown") {
      const detail = params.exceptionDetails;
      report.errors.push({
        renderer: rendererId,
        at: new Date().toISOString(),
        description: detail.exception?.description ?? detail.text,
        stack: detail.stackTrace,
      });
      persist();
    }
    if (method === "Network.loadingFailed")
      report.requests.push({ type: "failed", error: params.errorText });
    if (
      method === "Network.requestWillBeSent" &&
      /^https?:/u.test(params.request.url)
    )
      report.requests.push({ type: "network", url: params.request.url });
  });
  await guest.debugger.sendCommand("Runtime.enable");
  for (let attempt = 0; attempt < 400; attempt++) {
    if (!guest.isLoading()) {
      const text = await evaluate("document.body.innerText");
      const fixtureVisible =
        kind === "docs"
          ? await evaluate(
              'Boolean(window.__aidocs?.getWorkspaceState()?.ready) && window.__aidocs.getWorkspaceState().state?.stage === "ready" && Boolean(document.querySelector(".editor-scroll .ProseMirror")?.textContent?.trim())',
            )
          : kind === "sheets"
            ? await evaluate(
                'Boolean(window.__aisheets?.getWorkspaceState()?.ready) && document.querySelectorAll("span.univer-truncate.univer-outline-none").length > 0',
              )
            : /幻灯片\s+\d+\s*\/\s*\d+/u.test(text) &&
              !text.includes("已新建空白演示文稿");
      if (!text.includes("正在打开") && fixtureVisible) {
        report.opens.push({
          renderer: guest.id,
          url: guest.getURL(),
          digest: hash(readFileSync(file)),
          at: new Date().toISOString(),
        });
        persist();
        return { ready: true, renderer: guest.id, file, text };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Editor did not finish loading");
}
async function command(request) {
  report.commands.push({ ...request, at: new Date().toISOString() });
  if (request.action === "navigate") {
    assert(previewMode === "read-only", "Navigation acceptance requires a source preview");
    await host.navigate(lease.id, request.anchor ?? null);
    return {
      renderer: guest.id,
      connection: await evaluate("window.cataOfficeWorkspace.connection()"),
      fileDigest: hash(readFileSync(file)),
    };
  }
  if (request.action === "front") {
    app.focus({ steal: true });
    win.show();
    win.focus();
    win.moveTop();
    guest.focus();
    await guest.debugger.sendCommand("Page.bringToFront");
    const pageState =
      '({ visibility: document.visibilityState, focused: document.hasFocus() })';
    return {
      guest: await evaluate(pageState),
      host: await win.webContents.executeJavaScript(pageState),
      windowVisible: win.isVisible(),
      windowFocused: win.isFocused(),
      views: win.contentView.children.map((view) => ({
        visible: view.getVisible(),
        bounds: view.getBounds(),
      })),
    };
  }
  if (request.action === "inspect") return evaluate(request.expression);
  if (request.action === "snapshot") {
    const name = `${kind}-${request.name || "state"}.png`;
    const capture = await guest.debugger.sendCommand("Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
    });
    const bytes = Buffer.from(capture.data, "base64");
    writeFileSync(path.join(evidence, name), bytes);
    const text = await evaluate("document.body.innerText");
    writeFileSync(path.join(evidence, name.replace(/png$/u, "txt")), text);
    report.screenshots.push({ name, digest: hash(bytes) });
    return {
      name,
      text,
      fileDigest: hash(readFileSync(file)),
      saves: report.saves,
    };
  }
  if (request.action === "click") {
    let { x, y } = request;
    if (request.selector) {
      const bounds = await evaluate(
        `(() => { const e = document.querySelector(${JSON.stringify(request.selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height}; })()`,
      );
      assert(
        bounds && bounds.width > 0 && bounds.height > 0,
        "Visible click target missing",
      );
      ({ x, y } = bounds);
    }
    assert(Number.isFinite(x) && Number.isFinite(y));
    const clickCount = request.count || 1;
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      x,
      y,
      clickCount,
    });
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      x,
      y,
      clickCount,
    });
    return { clicked: { x, y, clickCount } };
  }
  if (request.action === "scroll") {
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: request.x ?? 1050,
      y: request.y ?? 650,
      deltaX: request.deltaX ?? 0,
      deltaY: request.deltaY ?? 600,
    });
    return { scrolled: request.deltaY ?? 600 };
  }
  if (request.action === "key") {
    const params = {
      key: request.key,
      code: request.code || request.key,
      modifiers: request.modifiers || 0,
      windowsVirtualKeyCode: request.keyCode || 0,
      nativeVirtualKeyCode: request.keyCode || 0,
    };
    await guest.debugger.sendCommand("Input.dispatchKeyEvent", {
      ...params,
      type: "keyDown",
      ...(request.commands ? { commands: request.commands } : {}),
    });
    await guest.debugger.sendCommand("Input.dispatchKeyEvent", {
      ...params,
      type: "keyUp",
    });
    return { pressed: request.key };
  }
  if (request.action === "type") {
    await guest.debugger.sendCommand("Input.insertText", {
      text: request.text,
    });
    return { typed: request.text.length };
  }
  if (request.action === "reopen") {
    const previous = guest.id;
    assert(
      await host.close(lease.id),
      "Close guard did not approve clean editor",
    );
    const result = await open();
    assert.notEqual(guest.id, previous, "Reopen must create a new renderer");
    return result;
  }
  if (request.action === "finish") {
    const closed = await host.closeAll({ force: request.force === true });
    assert(closed, "Close guard declined");
    report.finishedAt = new Date().toISOString();
    report.finalDigest = hash(readFileSync(file));
    report.closed = true;
    // Preserve only synthetic saved Office output; never copy Chromium/userData.
    copyFileSync(file, path.join(evidence, path.basename(file)));
    persist();
    emit({
      finished: true,
      report: path.join(evidence, `${kind}-report.json`),
    });
    app.quit();
    return;
  }
  throw new Error("Unknown GUI harness command");
}
void (async () => {
  await app.whenReady();
  const runtime = await loadCataOfficeEditors(
    JSON.parse(readFileSync(layoutPath, "utf8")),
  );
  win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 820,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(
    'data:text/html,<body style="margin:0;background:white"></body>',
  );
  win.showInactive();
  const fileSessions = createCataOfficeEditorFileSessions();
  host = createCataOfficeEditorHost({
    mainWindowProvider: () => win,
    fileSessions: {
      ...fileSessions,
      async save(...args) {
        const saved = await fileSessions.save(...args);
        report.saves.push({
          revision: saved.revision,
          digest: saved.digest,
          at: new Date().toISOString(),
        });
        persist();
        return saved;
      },
    },
    editorFactories: runtime.factories,
    closeGuard: runtime.requestClose,
  });
  registerCataOfficeEditorIpc({
    ipcMain,
    workbenchIpc: ipcMain,
    hostProvider: () => host,
  });
  emit(await open());
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = Promise.resolve();
  input.on("line", (line) => {
    pending = pending.then(async () => {
      try {
        emit(await command(JSON.parse(line)));
      } catch (error) {
        report.errors.push(error.message);
        persist();
        emit({ error: error.message });
      }
    });
  });
  process.on("SIGINT", () => {
    report.interrupted = true;
    persist();
    app.exit(130);
  });
  setTimeout(
    () => {
      report.timeout = true;
      persist();
      app.exit(2);
    },
    20 * 60 * 1000,
  ).unref();
})().catch((error) => {
  report.errors.push(error.message);
  persist();
  console.error(error);
  app.exit(1);
});
