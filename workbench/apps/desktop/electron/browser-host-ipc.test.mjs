import assert from "node:assert/strict";
import { test } from "node:test";

import { registerBrowserHostIpc } from "./browser-host-ipc.mjs";

const SESSION = "catalyst-agent-browser:thread-a";
const BOUNDS = { x: 10, y: 20, width: 640, height: 480 };

test("routes every browser control to the requested session", async () => {
  const ipcMain = fakeIpcMain();
  const calls = [];
  let beforeShowCalls = 0;
  const host = browserHost(calls);
  registerBrowserHostIpc({
    ipcMain,
    browserHostProvider: () => host,
    beforeShow: () => { beforeShowCalls += 1; },
  });

  await ipcMain.invoke("browser-host:status", { session: SESSION });
  await ipcMain.invoke("browser-host:show", { bounds: BOUNDS, session: SESSION });
  await ipcMain.invoke("browser-host:hide", { session: SESSION });
  await ipcMain.invoke("browser-host:set-bounds", { bounds: BOUNDS, session: SESSION });
  await ipcMain.invoke("browser-host:open", {
    session: SESSION,
    url: "https://example.com",
  });
  await ipcMain.invoke("browser-host:back", { session: SESSION });
  await ipcMain.invoke("browser-host:forward", { session: SESSION });
  await ipcMain.invoke("browser-host:reload", { session: SESSION });
  await ipcMain.invoke("browser-host:set-zoom", { factor: 1.25, session: SESSION });
  await ipcMain.invoke("browser-host:tabs", { op: "list", session: SESSION });

  assert.deepEqual(calls, [
    ["status", SESSION],
    ["show", { bounds: BOUNDS, session: SESSION, surface: "agent-fronted" }],
    ["hide", SESSION, { force: true }],
    ["resize", SESSION, BOUNDS],
    ["openUrl", "https://example.com", { session: SESSION, surface: "agent-fronted" }],
    ["goBack", { session: SESSION }],
    ["goForward", { session: SESSION }],
    ["reload", { session: SESSION }],
    ["setZoom", SESSION, 1.25],
    ["tabs", { session: SESSION, op: "list", page: undefined, url: undefined }],
  ]);
  assert.equal(beforeShowCalls, 5);
});

test("rejects an invalid browser session without reaching the host", async () => {
  const ipcMain = fakeIpcMain();
  const calls = [];
  registerBrowserHostIpc({
    ipcMain,
    browserHostProvider: () => browserHost(calls),
  });

  for (const session of ["", " ", "x".repeat(501)]) {
    assert.deepEqual(
      await ipcMain.invoke("browser-host:status", { session }),
      { ready: false },
    );
  }
  assert.deepEqual(calls, []);
});

test("awaits asynchronous host results before wrapping them", async () => {
  const ipcMain = fakeIpcMain();
  registerBrowserHostIpc({
    ipcMain,
    browserHostProvider: () => ({
      openUrl: async (url) => ({ ok: true, url }),
    }),
  });

  assert.deepEqual(
    await ipcMain.invoke("browser-host:open", {
      session: SESSION,
      url: "https://example.com",
    }),
    { ready: true, ok: true, url: "https://example.com" },
  );
});

test("propagates asynchronous host rejection", async () => {
  const ipcMain = fakeIpcMain();
  registerBrowserHostIpc({
    ipcMain,
    browserHostProvider: () => ({
      reload: async () => { throw new Error("reload failed"); },
    }),
  });

  await assert.rejects(
    ipcMain.invoke("browser-host:reload", { session: SESSION }),
    /reload failed/,
  );
});

function fakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    invoke(channel, request) {
      return handlers.get(channel)({}, request);
    },
  };
}

function browserHost(calls) {
  const record = (method, ...args) => {
    calls.push([method, ...args]);
    return { ok: true };
  };
  return {
    goBack: (...args) => record("goBack", ...args),
    goForward: (...args) => record("goForward", ...args),
    hide: (...args) => record("hide", ...args),
    openUrl: (...args) => record("openUrl", ...args),
    reload: (...args) => record("reload", ...args),
    resize: (...args) => record("resize", ...args),
    setZoom: (...args) => record("setZoom", ...args),
    show: (...args) => record("show", ...args),
    status: (...args) => record("status", ...args),
    tabs: (...args) => record("tabs", ...args),
  };
}
