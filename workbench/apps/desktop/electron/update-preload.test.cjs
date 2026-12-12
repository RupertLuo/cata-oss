const assert = require("node:assert/strict");
const test = require("node:test");

const { createDesktopUpdatePreloadBridge } = require("./update-preload.cjs");

test("preload exposes argument-free update commands and exact listener cleanup", async () => {
  const invocations = [];
  const listeners = new Map();
  const removed = [];
  const ipcRenderer = {
    invoke(channel, ...args) {
      invocations.push([channel, args]);
      return Promise.resolve({ state: "idle" });
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
    removeListener(channel, listener) {
      removed.push([channel, listener]);
    },
  };
  const bridge = createDesktopUpdatePreloadBridge(ipcRenderer);
  await bridge.status();
  await bridge.check();
  await bridge.download();
  await bridge.requestInstall();
  await bridge.cancelInstall();
  await bridge.retryRecovery();
  await bridge.preferences();
  await bridge.setPreferences({ automaticChecks: true, backgroundDownloads: false });
  assert.deepEqual(invocations, [
    ["update:status", []],
    ["update:check", []],
    ["update:download", []],
    ["update:request-install", []],
    ["update:cancel-install", []],
    ["update:retry-recovery", []],
    ["update:preferences", []],
    ["update:set-preferences", [{ automaticChecks: true, backgroundDownloads: false }]],
  ]);

  const states = [];
  const unsubscribe = bridge.onState((state) => states.push(state));
  const listener = listeners.get("update:state");
  listener({}, { state: "ready", version: "0.1.46" });
  assert.deepEqual(states, [{ state: "ready", version: "0.1.46" }]);
  unsubscribe();
  assert.deepEqual(removed, [["update:state", listener]]);
});
