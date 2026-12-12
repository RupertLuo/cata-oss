import assert from "node:assert/strict";
import test from "node:test";

import { registerBrowserSurfaceIpc } from "./browser-surface-ipc.mjs";
import { createBrowserHost } from "./browser/browser-host.mjs";

const VIEWPORT = { x: 0, y: 0, width: 1280, height: 800 };

function createIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    invoke(channel, request) {
      return handlers.get(channel)?.({}, request);
    },
  };
}

function createHost() {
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
        getTitle: () => "",
        getURL: () => "",
        loadURL: async (url) => {
          this.webContents.getURL = () => url;
        },
        on: () => {},
        setWindowOpenHandler: () => {},
      };
    }

    setAutoResize() {}
    setBounds(bounds) {
      this.bounds = bounds;
    }
  }
  return createBrowserHost({
    BrowserViewClass: BrowserView,
    electronSession: {},
    mainWindow: window,
  });
}

function article(sessionId, url = "https://example.com/article", owner = "selected-channel-wechat") {
  return { owner, sessionId, bounds: VIEWPORT, url };
}

test("accepts only fixed owners and separates identical owner session IDs", async () => {
  const host = createHost();
  const ipcMain = createIpcMain();
  let beforeShowCalls = 0;
  registerBrowserSurfaceIpc({
    ipcMain,
    browserHostProvider: () => host,
    beforeShow: () => { beforeShowCalls += 1; },
  });

  const rejected = await ipcMain.invoke(
    "browser-surface:show",
    article("article-a", "https://example.com/rejected", "selected-channel"),
  );
  assert.deepEqual(rejected, { ready: false });

  await ipcMain.invoke("browser-surface:show", article("article-a"));
  await ipcMain.invoke(
    "browser-surface:show",
    article("article-a", "https://example.com/rss", "selected-channel-rss"),
  );
  assert.ok(host.status().sessions.some((entry) => (
    entry.session === "selected-channel-wechat:article-a"
  )));
  assert.ok(host.status().sessions.some((entry) => (
    entry.session === "selected-channel-rss:article-a"
  )));
  assert.equal(beforeShowCalls, 2);
});

test("records selected-channel browser surface lifecycle without exposing URLs", async () => {
  const host = createHost();
  const ipcMain = createIpcMain();
  const events = [];
  registerBrowserSurfaceIpc({
    ipcMain,
    browserHostProvider: () => host,
    recordTelemetry: (event) => events.push(event),
  });
  await ipcMain.invoke("browser-surface:show", article("article-a"));
  await ipcMain.invoke("browser-surface:resize", article("article-a", ""));
  await ipcMain.invoke("browser-surface:close", article("article-a", ""));
  assert.deepEqual(events.map(({ module, action, success }) => ({ module, action, success })), [
    { module: "browser", action: "opened", success: true },
    { module: "browser", action: "zoomed", success: true },
    { module: "browser", action: "closed", success: true },
  ]);
  assert.ok(events.every((event) => !Object.hasOwn(event, "url")));
});

test("closing the only active article leaves a consistent empty visible surface", async () => {
  const host = createHost();
  const ipcMain = createIpcMain();
  registerBrowserSurfaceIpc({ ipcMain, browserHostProvider: () => host });

  await ipcMain.invoke("browser-surface:show", article("article-a"));
  const result = await ipcMain.invoke("browser-surface:close", article("article-a", ""));

  assert.equal(result.closed, true);
  assert.equal(host.status().session, "selected-channel-wechat:article-a");
  assert.equal(host.status().visible_session, null);
  assert.deepEqual(host.status().sessions, []);
});

test("stale article resize and close leave the newer article visible", async () => {
  const host = createHost();
  const ipcMain = createIpcMain();
  registerBrowserSurfaceIpc({ ipcMain, browserHostProvider: () => host });

  await ipcMain.invoke("browser-surface:show", article("article-a"));
  await ipcMain.invoke("browser-surface:show", article("article-b"));
  await ipcMain.invoke("browser-surface:resize", article("article-a", ""));
  await ipcMain.invoke("browser-surface:close", article("article-a", ""));

  assert.equal(host.status().visible_session, "selected-channel-wechat:article-b");
  assert.ok(host.status().sessions.some((entry) => (
    entry.session === "selected-channel-wechat:article-b"
  )));
  assert.ok(!host.status().sessions.some((entry) => (
    entry.session === "selected-channel-wechat:article-a"
  )));
});

test("visible article ownership survives a background command until its own close", async () => {
  const host = createHost();
  const ipcMain = createIpcMain();
  registerBrowserSurfaceIpc({ ipcMain, browserHostProvider: () => host });

  await ipcMain.invoke("browser-surface:show", article("article-b"));
  await host.dispatchCommand({
    id: "qcc-1",
    action: "navigate",
    session: "followed-companies-qcc",
    url: "https://www.qcc.com/",
    windowMode: "background",
  });
  await ipcMain.invoke("browser-surface:resize", article("article-b", ""));

  assert.equal(host.status().session, "followed-companies-qcc");
  assert.equal(host.status().visible_session, "selected-channel-wechat:article-b");

  await ipcMain.invoke("browser-surface:close", article("article-b", ""));

  assert.equal(host.status().visible_session, null);
  assert.equal(host.status().session, "followed-companies-qcc");
});
