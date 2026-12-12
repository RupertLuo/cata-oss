import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
// Core regression: policy-before-load, navigation/readiness invalidation and bounded startup fallback.
// Fixture owner: each case owns its EventEmitter window/webContents, AbortController and host callbacks;
// recovery advances a case-local JS clock and observes reload, cancellation and degraded completion.
// Trigger: window runtime, readiness/recovery wiring or this fixture changes.
// Minimum entry: node --test apps/desktop/electron/workbench-window-runtime.test.mjs
// Does not prove real Renderer hangs, native Electron rendering or OS window teardown.
import { RENDERER_UNRESPONSIVE_GRACE_MS, MAX_RENDERER_UNRESPONSIVE_RELOADS } from "./renderer-unresponsive-recovery.mjs";
import { createWorkbenchWindowRuntime } from "./workbench-window-runtime.mjs";

function fixture({ development = true } = {}) {
  const calls = [];
  const handlers = new Map();
  const activity = { focused: true, visible: true, minimized: false };
  const sent = [];
  const bootstrapAbort = new AbortController();
  const degraded = Promise.withResolvers();
  const webContents = Object.assign(new EventEmitter(), {
    session: {
      clearCache: async () => {},
      webRequest: {
        onHeadersReceived: (handler) => {
          webContents.headers = handler;
        },
      },
    },
    setWindowOpenHandler: (handler) => {
      webContents.openWindow = handler;
    },
    setVisualZoomLevelLimits: () => {},
    setZoomFactor: () => {},
    stop: () => {},
    reload: () => {},
    isDestroyed: () => false,
    getOSProcessId: () => 123,
    send: (...args) => sent.push(args),
  });
  const window = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isFocused: () => activity.focused,
    isVisible: () => activity.visible,
    isMinimized: () => activity.minimized,
    show: () => calls.push("show"),
    loadURL: async () => {
      assert.ok(webContents.listenerCount("will-attach-webview") > 0);
      assert.ok(webContents.listenerCount("will-navigate") > 0);
      assert.equal(typeof webContents.openWindow, "function");
      calls.push("load");
    },
    loadFile: async () => calls.push("load-file"),
  });
  const runtime = createWorkbenchWindowRuntime({
    window,
    windowRegistry: { register: () => calls.push("register") },
    app: { getVersion: () => "1.0.0", getPath: () => "/tmp", quit: () => {} },
    dialog: {},
    shell: { openExternal: async () => {} },
    nativeTheme: {},
    authorizedRendererIpc: { handle: (channel, handler) => handlers.set(channel, handler) },
    installDesktopAlerts: () => {},
    appIconPath: "icon",
    desktopRoot: "/desktop",
    development,
    DEV_ORIGIN: "http://localhost:1420",
    packagedAppRoot: "file:///desktop/dist/",
    PRODUCTION_CSP: "default-src 'self'",
    errorLog: { hasCapacity: () => true },
    writeDiagnosticRecord: () => {},
    observability: {
      recordLifecycle: () => {},
      recordStartupStage: () => {},
      navigationStarted: () => calls.push("observe-navigation"),
    },
    nativeFailure: () => {},
    nativeBestEffortFailure: () => {},
    startupCoordinator: {
      completed: false,
      completeDegraded: async () => { calls.push("degraded"); degraded.resolve(); },
    },
    startupBootstrapAbortController: bootstrapAbort,
    rendererBusinessReadiness: {
      navigationStarted: () => calls.push("business-navigation"),
      reject: () => calls.push("reject-readiness"),
    },
    isQuitting: () => false,
    invalidateBrowserPartitions: () => calls.push("invalidate"),
    finishStartupShell: () => calls.push("finish-shell"),
    onClosed: () => calls.push("closed"),
    onNavigationStarted: () => calls.push("navigation-id"),
    handleDesktopBootstrapFailure: async (error) => {
      throw error;
    },
  });
  return { window, webContents, runtime, calls, bootstrapAbort, activity, sent, handlers, degraded: degraded.promise };
}

test("window policies are installed before the primary renderer loads", async (t) => {
  const f = fixture();
  t.after(() => f.window.emit("closed"));
  await f.runtime.load();
  assert.deepEqual(f.calls, ["register", "load"]);
  const event = {
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
  f.webContents.emit("will-navigate", event, "https://other.invalid");
  assert.equal(event.prevented, true);
});

test("navigation identity and business proof precede observation; close disposes guest policy", () => {
  const f = fixture();
  f.calls.length = 0;
  f.webContents.emit("did-start-navigation", {}, "url", false, true);
  assert.deepEqual(f.calls, [
    "invalidate",
    "navigation-id",
    "business-navigation",
    "observe-navigation",
  ]);
  f.window.emit("closed");
  assert.equal(f.webContents.listenerCount("will-attach-webview"), 0);
  assert.deepEqual(f.calls.slice(-3), [
    "invalidate",
    "reject-readiness",
    "closed",
  ]);
});

test("production CSP and the exact fallback navigation remain available", async (t) => {
  const f = fixture({ development: false });
  t.after(() => f.window.emit("closed"));
  let response;
  f.webContents.headers({ responseHeaders: { Existing: ["yes"] } }, (value) => {
    response = value;
  });
  assert.deepEqual(response.responseHeaders, {
    Existing: ["yes"],
    "Content-Security-Policy": ["default-src 'self'"],
  });
  let blocked = false;
  f.webContents.emit(
    "will-navigate",
    {
      preventDefault() {
        blocked = true;
      },
    },
    "file:///desktop/dist/startup-fallback.html",
  );
  assert.equal(blocked, false);
  await f.runtime.completeFallback();
  assert.deepEqual(f.calls.slice(-3), ["show", "finish-shell", "degraded"]);
});


test("persistent startup unresponsiveness cancels readiness and completes the fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  t.after(() => f.window.emit("closed"));
  const fallbackPaths = [];
  f.window.loadFile = async (path) => fallbackPaths.push(path);
  f.webContents.reload = () => f.calls.push("reload");
  f.runtime.readiness.rendererLoaded();
  f.window.emit("unresponsive");
  for (let attempt = 0; attempt <= MAX_RENDERER_UNRESPONSIVE_RELOADS; attempt += 1) {
    t.mock.timers.tick(RENDERER_UNRESPONSIVE_GRACE_MS);
  }
  await f.degraded;
  assert.equal(f.bootstrapAbort.signal.aborted, true);
  assert.equal(f.runtime.readiness.backendStartRequested(), false);
  assert.equal(f.calls.filter((call) => call === "reload").length, MAX_RENDERER_UNRESPONSIVE_RELOADS);
  assert.deepEqual(fallbackPaths, ["/desktop/public/startup-fallback.html"]);
  assert.deepEqual(f.calls.slice(-3), ["show", "finish-shell", "degraded"]);
});


test("publishes native window activity without treating embedded-view focus as an application return", (t) => {
  const f = fixture();
  t.after(() => f.window.emit("closed"));
  assert.deepEqual(f.handlers.get("window:get-activity")(), { focused: true, visible: true });
  f.webContents.emit("blur");
  f.webContents.emit("focus");
  assert.deepEqual(f.sent, []);
  f.activity.focused = false;
  f.window.emit("blur");
  f.activity.minimized = true;
  f.window.emit("minimize");
  f.activity.minimized = false;
  f.window.emit("restore");
  f.activity.focused = true;
  f.window.emit("focus");
  f.window.emit("show");
  assert.deepEqual(f.sent, [
    ["window:activity-changed", { focused: false, visible: true }],
    ["window:activity-changed", { focused: false, visible: false }],
    ["window:activity-changed", { focused: false, visible: true }],
    ["window:activity-changed", { focused: true, visible: true }],
  ]);
  f.activity.visible = false;
  f.window.emit("hide");
  assert.deepEqual(f.handlers.get("window:get-activity")(), { focused: false, visible: false });
  f.window.emit("closed");
  assert.equal(f.window.listenerCount("focus"), 0);
  assert.equal(f.window.listenerCount("hide"), 0);
});
