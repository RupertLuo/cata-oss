// Core regression: session/task ownership, visible-view selection and bounded network capture.
// Fixture owner: this file creates independent fake BrowserViews, EventEmitters and CDP replies;
// diagnostic writer state is reset after each case. Network waits use case-owned promises/timers.
// Trigger: browser-host session routing, capture admission/cleanup or these fixtures change.
// Minimum entry: node --test apps/desktop/electron/browser/browser-host.test.mjs
// Does not prove native view geometry, Chromium/CDP compatibility or real network capture.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { EventEmitter } from "node:events";

import { configureElectronDiagnosticWriter } from "../best-effort-diagnostics.mjs";
import { createBrowserHost } from "./browser-host.mjs";

const VIEWPORT = { x: 0, y: 0, width: 1280, height: 800 };

afterEach(() => configureElectronDiagnosticWriter(null));

function createHost({ notify } = {}) {
  const browserViews = [];
  const window = {
    addBrowserView(view) {
      browserViews.push(view);
    },
    getBrowserViews() {
      return browserViews;
    },
    removeBrowserView(view) {
      const index = browserViews.indexOf(view);
      if (index >= 0) browserViews.splice(index, 1);
    },
    setTopBrowserView() {},
  };
  class BrowserView {
    constructor() {
      this.webContents = {
        canGoBack: () => false,
        canGoForward: () => false,
        executeJavaScript: async () => undefined,
        getTitle: () => "",
        getURL: () => "",
        loadURL: async (url) => {
          this.webContents.getURL = () => url;
        },
        on: () => {},
        setWindowOpenHandler: () => {},
        setZoomFactor: (factor) => {
          this.webContents.zoomFactor = factor;
        },
        zoomFactor: 1,
      };
    }

    setAutoResize() {}
    setBounds() {}
  }
  return createBrowserHost({
    BrowserViewClass: BrowserView,
    electronSession: {},
    mainWindow: window,
    notify,
  });
}

test("stale agent owners cannot resize or hide the current article", () => {
  const host = createHost();
  host.show({ session: "selected-channel:article:1", bounds: VIEWPORT });

  host.resize("catalyst-agent-browser", { x: 20, y: 20, width: 400, height: 300 });
  host.hide("catalyst-agent-browser");

  assert.equal(host.status().visible_session, "selected-channel:article:1");
});

test("status reports the active session's zoom so a toolbar can show it", () => {
  const host = createHost();
  host.show({ session: "catalyst-agent-browser", bounds: VIEWPORT });

  assert.equal(host.status().zoom, 1, "a session that has never zoomed reads as 100%");

  host.setZoom("catalyst-agent-browser", 1.25);
  assert.equal(host.status().zoom, 1.25);

  // Clamped by the host, not by its callers: the toolbar, the daemon and the QCC surface all
  // reach the same method, so the bound has to hold here.
  host.setZoom("catalyst-agent-browser", 9);
  assert.equal(host.status().zoom, 2);
  host.setZoom("catalyst-agent-browser", 0.01);
  assert.equal(host.status().zoom, 0.4);
});

test("zoom belongs to its own session", () => {
  const host = createHost();
  host.show({ session: "catalyst-agent-browser", bounds: VIEWPORT });
  host.setZoom("catalyst-agent-browser", 1.5);

  host.show({ session: "followed-companies-qcc", bounds: VIEWPORT, surface: "user-browser" });

  assert.equal(host.status().session, "followed-companies-qcc");
  assert.equal(host.status().zoom, 1, "another surface's zoom does not follow the user here");
});

test("reads status for a requested session without following the latest active session", async () => {
  const host = createHost();
  await host.openUrl("https://a.example", {
    session: "catalyst-agent-browser:thread-a",
  });
  await host.openUrl("https://b.example", {
    session: "catalyst-agent-browser:thread-b",
  });

  assert.equal(
    host.status("catalyst-agent-browser:thread-a").session,
    "catalyst-agent-browser:thread-a",
  );
  assert.equal(
    host.status("catalyst-agent-browser:thread-a").url,
    "https://a.example",
  );
  assert.equal(
    host.status("catalyst-agent-browser:thread-b").url,
    "https://b.example",
  );
});

test("opening a URL waits for panel bounds before attaching the native view", async () => {
  const host = createHost();
  const session = "catalyst-agent-browser:thread-a";

  await host.openUrl("https://example.com", { session, surface: "agent-fronted" });

  assert.equal(host.status(session).visible_session, null);
  host.show({ session, bounds: { x: 700, y: 80, width: 420, height: 600 } });
  assert.equal(host.status(session).visible_session, session);
});

test("hiding the qcc surface preserves its browser session", () => {
  const host = createHost();
  host.show({ session: "followed-companies-qcc", bounds: VIEWPORT, surface: "user-browser" });

  host.hide("followed-companies-qcc");

  assert.equal(host.status().visible_session, null);
  assert.ok(host.status().sessions.some((entry) => entry.session === "followed-companies-qcc"));
});

test("direct commands target the visible agent session by default", async () => {
  const bridge = createBrowserHost();
  bridge.handleCommand = async (command) => command;

  const result = await bridge.dispatchCommand({ id: "direct", action: "bind" });

  assert.equal(result.session, "catalyst-agent-browser");
});

test("direct commands preserve an explicit session", async () => {
  const bridge = createBrowserHost();
  bridge.handleCommand = async (command) => command;

  const result = await bridge.dispatchCommand({
    id: "direct",
    action: "bind",
    session: "external-browser",
  });

  assert.equal(result.session, "external-browser");
});

test("background commands cannot replace the visible selected-channel session", async () => {
  const host = createHost();
  host.show({ session: "selected-channel:article:1", bounds: VIEWPORT });

  await host.dispatchCommand({
    id: "qcc-1",
    action: "navigate",
    session: "followed-companies-qcc",
    url: "https://www.qcc.com/",
    windowMode: "background",
  });

  assert.equal(host.status().visible_session, "selected-channel:article:1");
  assert.equal(host.status().session, "followed-companies-qcc");
});

test("only the agent command marks navigation activity for panel auto-open", async () => {
  const activities = [];
  const host = createHost({ notify: (activity) => activities.push(activity) });

  await host.dispatchCommand({
    id: "navigate",
    action: "navigate",
    session: "catalyst-agent-browser:thread-a",
    url: "https://example.com",
  });

  assert.equal(
    activities.filter((activity) => (
      activity.action === "navigate" && activity.source === "agent"
    )).length,
    1,
  );
  assert.ok(activities.some((activity) => (
    activity.action === "navigate" && activity.source === "page"
  )));
});

test("command failures cannot return an unbounded exception message", async () => {
  const bridge = createBrowserHost();
  bridge.runCommandAction = async () => { throw new Error("x".repeat(1024 * 1024)); };

  const result = await bridge.handleCommand({ id: "failure", action: "exec" });

  assert.equal(result.ok, false);
  assert.equal(result.error.length, 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8 * 1024);
});

test("network capture retains a bounded aggregate response window", async () => {
  const { host, debuggers, sentCommands } = createNetworkHost();
  await host.dispatchCommand({ id: "start", action: "network-capture-start" });
  const debuggerApi = debuggers[0];

  for (let index = 0; index < 20; index += 1) {
    debuggerApi.emit("message", {}, "Network.requestWillBeSent", {
      requestId: `request-${index}`,
      request: {
        url: `https://example.com/${index}`,
        method: "GET",
        headers: { large: "x".repeat(1024 * 1024) },
      },
    });
  }
  const result = await host.dispatchCommand({ id: "read", action: "network-capture-read" });

  assert.equal(result.ok, true);
  assert.ok(result.data.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16 * 1024 * 1024);
  assert.deepEqual(
    sentCommands.find(({ command }) => command === "Network.enable")?.params,
    {
      maxPostDataSize: 1024 * 1024,
      maxResourceBufferSize: 1024 * 1024,
      maxTotalBufferSize: 15 * 1024 * 1024,
    },
  );
});

test("network capture admits only a fixed number of pending body fetches", async () => {
  const pending = new Promise(() => {});
  const { host, debuggers, sentCommands } = createNetworkHost({
    bodyResult: pending,
    networkBodyFetchTimeoutMs: 10,
  });
  await host.dispatchCommand({ id: "start", action: "network-capture-start" });
  const debuggerApi = debuggers[0];

  for (let index = 0; index < 20; index += 1) {
    const requestId = `request-${index}`;
    debuggerApi.emit("message", {}, "Network.requestWillBeSent", {
      requestId,
      request: { url: `https://example.com/${index}`, method: "GET", headers: {} },
    });
    debuggerApi.emit("message", {}, "Network.loadingFinished", { requestId });
  }

  assert.equal(
    sentCommands.filter(({ command }) => command === "Network.getResponseBody").length,
    8,
  );
});

test("network capture permits only one page to own producer buffers", async () => {
  const { host, debuggers } = createNetworkHost();
  assert.equal((await host.dispatchCommand({
    id: "start-a",
    action: "network-capture-start",
    session: "capture-a",
  })).ok, true);
  assert.equal((await host.dispatchCommand({
    id: "start-b",
    action: "network-capture-start",
    session: "capture-b",
  })).ok, false);

  await host.dispatchCommand({ id: "read-a", action: "network-capture-read", session: "capture-a" });
  assert.equal((await host.dispatchCommand({
    id: "start-b-2",
    action: "network-capture-start",
    session: "capture-b",
  })).ok, true);
  assert.equal(debuggers.length, 2);
});

test("network capture reserves its producer owner before enable completes", async () => {
  let finishEnable;
  const { host } = createNetworkHost({
    enableResult: new Promise((resolve) => { finishEnable = resolve; }),
  });
  const first = host.dispatchCommand({
    id: "start-a",
    action: "network-capture-start",
    session: "capture-a",
  });
  await new Promise((resolve) => setImmediate(resolve));

  const second = await host.dispatchCommand({
    id: "start-b",
    action: "network-capture-start",
    session: "capture-b",
  });
  assert.equal(second.ok, false);
  finishEnable({});
  assert.equal((await first).ok, true);
});

test("network capture rejects same-page reentry while enable is pending", async () => {
  let finishEnable;
  const { host } = createNetworkHost({
    enableResult: new Promise((resolve) => { finishEnable = resolve; }),
  });
  const first = host.dispatchCommand({ id: "start-1", action: "network-capture-start" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({ id: "start-2", action: "network-capture-start" })).ok, false);
  finishEnable({});
  assert.equal((await first).ok, true);
});

test("network capture cannot revive after its page closes during setup", async () => {
  let finishLoad;
  const { host, sentCommands } = createNetworkHost({
    initialUrl: "",
    loadResult: new Promise((resolve) => { finishLoad = resolve; }),
  });
  const starting = host.dispatchCommand({
    id: "start-a",
    action: "network-capture-start",
    session: "capture-a",
  });
  await new Promise((resolve) => setImmediate(resolve));
  host.close({ session: "capture-a" });
  finishLoad({});

  assert.equal((await starting).ok, false);
  assert.equal(sentCommands.some(({ command }) => command === "Network.enable"), false);
  assert.equal((await host.dispatchCommand({
    id: "start-b",
    action: "network-capture-start",
    session: "capture-b",
  })).ok, true);
});

test("cleanup waits for pending enable before disabling and releasing its owner", async (t) => {
  // Only the JS waiter uses virtual time; the pending CDP producer still needs explicit settlement.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishEnable;
  const { host, sentCommands } = createNetworkHost({
    enableResult: new Promise((resolve) => { finishEnable = resolve; }),
    networkBodyFetchTimeoutMs: 5,
  });
  t.after(async () => {
    finishEnable({});
    host.stop();
    await new Promise((resolve) => setImmediate(resolve));
  });
  const starting = host.dispatchCommand({ id: "start-a", action: "network-capture-start" });
  await new Promise((resolve) => setImmediate(resolve));
  const reading = host.dispatchCommand({ id: "read-a", action: "network-capture-read" });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5);
  assert.equal((await reading).ok, true);

  assert.equal(sentCommands.some(({ command }) => command === "Network.disable"), false);
  assert.equal((await host.dispatchCommand({ id: "start-b", action: "network-capture-start", session: "capture-b" })).ok, false);
  finishEnable({});
  assert.equal((await starting).ok, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentCommands.some(({ command }) => command === "Network.disable"), true);
  assert.equal((await host.dispatchCommand({ id: "start-b-2", action: "network-capture-start", session: "capture-b" })).ok, true);
});

test("failed network enable cleans its producer before another page takes ownership", async () => {
  let enableCalls = 0;
  const { host, debuggers, sentCommands } = createNetworkHost({
    enableResult: () => {
      enableCalls += 1;
      if (enableCalls === 1) throw new Error("enable failed");
      return {};
    },
  });

  assert.equal((await host.dispatchCommand({
    id: "start-a",
    action: "network-capture-start",
    session: "capture-a",
  })).ok, false);
  assert.equal(debuggers[0].listenerCount("message"), 0);
  assert.equal(sentCommands.some(({ command }) => command === "Network.disable"), true);
  assert.equal((await host.dispatchCommand({
    id: "start-b",
    action: "network-capture-start",
    session: "capture-b",
  })).ok, true);
});

test("network read keeps admission closed after its disable waiter times out", async () => {
  let finishDisable;
  const { host } = createNetworkHost({
    disableResult: new Promise((resolve) => { finishDisable = resolve; }),
    networkBodyFetchTimeoutMs: 5,
  });
  await host.dispatchCommand({ id: "start-a", action: "network-capture-start", session: "capture-a" });
  assert.equal((await host.dispatchCommand({ id: "read-a", action: "network-capture-read", session: "capture-a" })).ok, true);
  assert.equal((await host.dispatchCommand({ id: "start-b", action: "network-capture-start", session: "capture-b" })).ok, false);
  finishDisable({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({ id: "start-b-2", action: "network-capture-start", session: "capture-b" })).ok, true);
});

test("network capture restart stays closed until the underlying body owner settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishBody;
  const { host, debuggers } = createNetworkHost({
    bodyResult: new Promise((resolve) => { finishBody = resolve; }),
    networkBodyFetchTimeoutMs: 5,
  });
  t.after(async () => {
    finishBody({ body: "", base64Encoded: false });
    host.stop();
    await new Promise((resolve) => setImmediate(resolve));
  });
  await host.dispatchCommand({ id: "start-1", action: "network-capture-start" });
  const debuggerApi = debuggers[0];
  debuggerApi.emit("message", {}, "Network.requestWillBeSent", {
    requestId: "request-1",
    request: { url: "https://example.com", method: "GET", headers: {} },
  });
  debuggerApi.emit("message", {}, "Network.loadingFinished", { requestId: "request-1" });

  assert.equal((await host.dispatchCommand({ id: "start-2", action: "network-capture-start" })).ok, false);
  t.mock.timers.tick(5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({ id: "start-3", action: "network-capture-start" })).ok, false);
  finishBody({ body: "", base64Encoded: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({ id: "read", action: "network-capture-read" })).ok, true);
  assert.equal((await host.dispatchCommand({ id: "start-4", action: "network-capture-start" })).ok, true);
});

test("network capture skips body materialization when producer size evidence is over budget", async () => {
  const { host, debuggers, sentCommands } = createNetworkHost();
  await host.dispatchCommand({ id: "start", action: "network-capture-start" });
  const debuggerApi = debuggers[0];
  debuggerApi.emit("message", {}, "Network.requestWillBeSent", {
    requestId: "request-1",
    request: { url: "https://example.com", method: "GET", headers: {} },
  });
  debuggerApi.emit("message", {}, "Network.loadingFinished", {
    requestId: "request-1",
    encodedDataLength: (1024 * 1024) + 1,
  });

  const result = await host.dispatchCommand({ id: "read", action: "network-capture-read" });
  assert.equal(sentCommands.some(({ command }) => command === "Network.getResponseBody"), false);
  assert.equal(result.data[0].responseBodyTruncated, true);
});

test("closing a capture page keeps other pages out until disable settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishDisable;
  const { host, debuggers } = createNetworkHost({
    disableResult: new Promise((resolve) => { finishDisable = resolve; }),
    networkBodyFetchTimeoutMs: 5,
  });
  t.after(async () => {
    finishDisable({});
    host.stop();
    await new Promise((resolve) => setImmediate(resolve));
  });
  await host.dispatchCommand({ id: "start-a", action: "network-capture-start", session: "capture-a" });

  host.close({ session: "capture-a" });
  assert.equal(debuggers[0].listenerCount("message"), 0);
  t.mock.timers.tick(5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({
    id: "start-b", action: "network-capture-start", session: "capture-b",
  })).ok, false);

  finishDisable({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.dispatchCommand({
    id: "start-b-2", action: "network-capture-start", session: "capture-b",
  })).ok, true);
});

test("stopping the browser host releases its network producer exactly once", async () => {
  const { host, debuggers, sentCommands } = createNetworkHost();
  await host.dispatchCommand({ id: "start", action: "network-capture-start" });

  host.stop();
  host.stop();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(debuggers[0].listenerCount("message"), 0);
  assert.equal(sentCommands.filter(({ command }) => command === "Network.disable").length, 1);
});

function createNetworkHost({
  bodyResult = {},
  disableResult = {},
  enableResult = {},
  initialUrl = "about:blank",
  loadResult = {},
  networkBodyFetchTimeoutMs = 10,
} = {}) {
  const debuggers = [];
  const sentCommands = [];
  class BrowserView {
    constructor() {
      const debuggerApi = new EventEmitter();
      const debuggerIndex = debuggers.length;
      debuggerApi.isAttached = () => true;
      debuggerApi.sendCommand = async (command, params) => {
        sentCommands.push({ command, debuggerIndex, params });
        if (command === "Network.getResponseBody") return bodyResult;
        if (command === "Network.disable") return disableResult;
        if (command === "Network.enable") {
          return typeof enableResult === "function"
            ? enableResult({ debuggerIndex, params })
            : enableResult;
        }
        return {};
      };
      debuggers.push(debuggerApi);
      let currentUrl = initialUrl;
      this.webContents = {
        close: () => {},
        debugger: debuggerApi,
        getTitle: () => "",
        getURL: () => currentUrl,
        loadURL: async (url) => {
          await loadResult;
          currentUrl = url;
        },
        on: () => {},
        setWindowOpenHandler: () => {},
      };
    }
  }
  return {
    debuggers,
    sentCommands,
    host: createBrowserHost({
      BrowserViewClass: BrowserView,
      electronSession: {},
      mainWindow: null,
      networkBodyFetchTimeoutMs,
    }),
  };
}

test("tabs remain owned by the exact task, including after closing the first tab", async () => {
  const host = createHost();
  const a = "catalyst-agent-browser:thread-a";
  const b = "catalyst-agent-browser:thread-b";
  await host.openUrl("https://a.example", { session: a });
  const first = host.status(a).page;
  await host.tabs({ session: a, op: "new", url: "https://a2.example" });
  const second = host.status(a).page;
  await host.openUrl("https://b.example", { session: b });
  const foreign = host.status(b).page;
  assert.equal(host.status(a).sessions.length, 2);
  assert.equal(host.status(b).sessions.length, 1);
  assert.equal((await host.tabs({ session: a, op: "select", page: foreign })).ok, false);
  assert.equal((await host.dispatchCommand({ session: a, action: "navigate", page: foreign, url: "https://wrong.example" })).ok, false);
  await host.tabs({ session: a, op: "close", page: first });
  assert.equal(host.status(a).page, second);
  assert.equal(host.status(a).sessions.length, 1);
  assert.equal(host.status(b).url, "https://b.example");
  await host.tabs({ session: a, op: "close", page: second });
  assert.deepEqual(host.status(a).sessions, []);
  assert.equal(host.status(b).page, foreign);
  host.stop();
});

test("hiding a task's selected child tab detaches its visible surface", async () => {
  const host = createHost();
  const session = "catalyst-agent-browser:thread-a";
  await host.tabs({ session, op: "new" });
  host.show({ session, bounds: VIEWPORT });
  assert.equal(host.status(session).visible, true);
  host.hide(session);
  assert.equal(host.status(session).visible, false);
  host.stop();
});

test("listing creates no tabs and closing a background tab preserves selection", async () => {
  const host = createHost();
  const session = "catalyst-agent-browser:a";
  assert.deepEqual((await host.dispatchCommand({session, action: "tabs", op: "list"})).data, []);
  await host.tabs({session, op: "new"});
  assert.equal(host.status(session).sessions.length, 1);
  const first = host.status(session).page;
  await host.tabs({session, op: "new"});
  await host.tabs({session, op: "new"});
  const selected = host.status(session).page;
  await host.tabs({session, op: "close", page: first});
  assert.equal(host.status(session).page, selected);
  assert.equal(host.status(session).sessions.length, 2);
  host.stop();
});
