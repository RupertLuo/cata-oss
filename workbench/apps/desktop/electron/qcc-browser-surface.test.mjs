import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";

import { registerQccBrowserSurfaceIpc } from "./qcc-browser-surface.mjs";

const BOUNDS = { x: 0, y: 52, width: 800, height: 600 };

function createIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    handlers,
  };
}

function createManager() {
  return {
    hide: mock.fn(() => ({ ready: true })),
    resize: mock.fn(() => ({ ready: true })),
    setZoom: mock.fn(() => ({ ready: true })),
    show: mock.fn(async () => ({ ready: true, handle: "opaque-surface-handle-1" })),
  };
}

test("qcc surface exposes only opaque handle-bound operations", async () => {
  const ipcMain = createIpcMain();
  const manager = createManager();
  registerQccBrowserSurfaceIpc({ ipcMain, managerProvider: () => manager });

  const shown = await ipcMain.handlers.get("qcc-browser-surface:show")({}, BOUNDS);
  const resized = await ipcMain.handlers.get("qcc-browser-surface:resize")({}, {
    handle: shown.handle,
    bounds: BOUNDS,
  });
  const zoomed = await ipcMain.handlers.get("qcc-browser-surface:set-zoom")({}, {
    handle: shown.handle,
    factor: 0.8,
  });
  const hidden = await ipcMain.handlers.get("qcc-browser-surface:hide")({}, {
    handle: shown.handle,
  });

  assert.deepEqual(shown, { ready: true, handle: "opaque-surface-handle-1" });
  assert.deepEqual(resized, { ready: true });
  assert.deepEqual(zoomed, { ready: true });
  assert.deepEqual(hidden, { ready: true });
  assert.deepEqual(manager.resize.mock.calls[0].arguments, [shown.handle, BOUNDS]);
  assert.deepEqual(manager.setZoom.mock.calls[0].arguments, [shown.handle, 0.8]);
  assert.deepEqual(manager.hide.mock.calls[0].arguments, [shown.handle]);
});

test("qcc surface records opaque lifecycle events", async () => {
  const ipcMain = createIpcMain();
  const manager = createManager();
  const events = [];
  registerQccBrowserSurfaceIpc({
    ipcMain,
    managerProvider: () => manager,
    recordTelemetry: (event) => events.push(event),
  });
  const shown = await ipcMain.handlers.get("qcc-browser-surface:show")({}, BOUNDS);
  await ipcMain.handlers.get("qcc-browser-surface:set-zoom")({}, {
    handle: shown.handle,
    factor: 0.8,
  });
  await ipcMain.handlers.get("qcc-browser-surface:hide")({}, { handle: shown.handle });
  assert.deepEqual(events.map(({ module, action, success }) => ({ module, action, success })), [
    { module: "browser", action: "opened", success: true },
    { module: "browser", action: "zoomed", success: true },
    { module: "browser", action: "closed", success: true },
  ]);
  assert.ok(events.every((event) => !Object.hasOwn(event, "handle")));
});

test("qcc surface rejects extra fields, malformed bounds, and extra IPC arguments", async () => {
  const ipcMain = createIpcMain();
  const manager = createManager();
  registerQccBrowserSurfaceIpc({ ipcMain, managerProvider: () => manager });
  const show = ipcMain.handlers.get("qcc-browser-surface:show");
  const resize = ipcMain.handlers.get("qcc-browser-surface:resize");
  const hide = ipcMain.handlers.get("qcc-browser-surface:hide");

  assert.deepEqual(await show({}, { ...BOUNDS, url: "https://example.com" }), { ready: false });
  assert.deepEqual(await show({}, { ...BOUNDS, session: "other" }), { ready: false });
  assert.deepEqual(await show({}, { ...BOUNDS, width: 0 }), { ready: false });
  assert.deepEqual(await show({}, { ...BOUNDS, x: Number.POSITIVE_INFINITY }), { ready: false });
  assert.deepEqual(await show({}, BOUNDS, { script: "alert(1)" }), { ready: false });
  const handle = "opaque-surface-handle-1";
  assert.deepEqual(await resize({}, { handle, bounds: BOUNDS, accountId: "forged" }), { ready: false });
  assert.deepEqual(await resize({}, { handle, bounds: BOUNDS, ownerNamespaceId: "forged" }), { ready: false });
  assert.deepEqual(await hide({}, { handle, partition: "persist:forged" }), { ready: false });
  assert.deepEqual(await hide({}, { handle }, { accountEpoch: 9 }), { ready: false });

  assert.equal(manager.show.mock.callCount(), 0);
  assert.equal(manager.resize.mock.callCount(), 0);
  assert.equal(manager.hide.mock.callCount(), 0);
});

test("preload exposes only handle-bound QCC surface methods without identity fields", async () => {
  const preload = await readFile(new URL("./preload.cjs", import.meta.url), "utf8");
  const block = preload.match(
    /qccBrowserSurface:\s*\{(?<body>[\s\S]*?)\r?\n\s*\},\r?\n\s*cataOffice:/u,
  )?.groups?.body;

  assert.ok(block);
  assert.deepEqual(
    [...block.matchAll(/^\s+(?<method>[A-Za-z]+):/gmu)].map((match) => match.groups.method),
    ["show", "resize", "hide", "setZoom"],
  );
  assert.doesNotMatch(block, /account|namespace|partition|serviceInstance|epoch|status|open|back|forward|reload|url|session|script|keyno/iu);
});
