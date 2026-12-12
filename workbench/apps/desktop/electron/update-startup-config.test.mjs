import assert from "node:assert/strict";
import test from "node:test";

import {
  createUnavailableDesktopUpdater,
  loadUpdateStartupConfig,
} from "./update-startup-config.mjs";

test("uses the durable update identity and preferences when available", async () => {
  const preferencesStore = { read() {}, write() {} };
  const result = await loadUpdateStartupConfig({
    load: async () => ({ deviceId: "device-1", preferencesStore }),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  assert.deepEqual(result, {
    deviceId: "device-1",
    preferencesStore,
    status: "configured",
  });
});

test("update storage failure disables updates without blocking Workbench", async () => {
  const failures = [];
  const result = await loadUpdateStartupConfig({
    load: async () => {
      throw new Error("controlled folder access");
    },
    randomId: () => "ephemeral-device",
    onDegraded: (error) => failures.push(error.message),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  assert.equal(result.status, "degraded");
  assert.equal(result.deviceId, "ephemeral-device");
  assert.deepEqual(result.preferencesStore.read(), {
    automaticChecks: false,
    backgroundDownloads: false,
  });
  assert.deepEqual(failures, ["controlled folder access"]);
});

test("a bounded timeout falls back while retaining the late load handler", async () => {
  let expire;
  const pending = loadUpdateStartupConfig({
    load: () => new Promise(() => {}),
    randomId: () => "ephemeral-device",
    setTimer: (callback) => {
      expire = callback;
      return 1;
    },
    clearTimer: () => undefined,
  });
  expire();
  assert.equal((await pending).status, "degraded");
});

test("unavailable updater keeps preferences usable without install actions", async () => {
  let preferences = { automaticChecks: true, backgroundDownloads: false };
  const updater = createUnavailableDesktopUpdater({
    preferencesStore: {
      read: () => ({ ...preferences }),
      write: (next) => {
        preferences = { ...next };
        return { ...preferences };
      },
    },
  });
  assert.deepEqual(updater.status(), { state: "failed", retryable: true });
  assert.deepEqual(await updater.check(), { state: "failed", retryable: true });
  assert.deepEqual(updater.preferences(), preferences);
  assert.deepEqual(
    await updater.setPreferences({
      automaticChecks: false,
      backgroundDownloads: false,
    }),
    { automaticChecks: false, backgroundDownloads: false },
  );
  await assert.rejects(updater.download(), /unavailable/u);
});
