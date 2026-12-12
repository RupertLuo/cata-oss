import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  invalidateRendererCacheForVersionChange,
  prepareRendererCacheForStartup,
} from "./renderer-cache-recovery.mjs";

test("initial unknown version clears legacy caches before recording a marker", async (context) => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-renderer-cache-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const electronSession = {
    clearCache: async () => calls.push("cache"),
    clearStorageData: async () => calls.push("storage"),
  };
  assert.equal(
    await invalidateRendererCacheForVersionChange({
      electronSession,
      userDataPath: root,
      appVersion: "1.0.0",
    }),
    "cleared",
  );
  assert.deepEqual(calls, ["cache", "storage"]);
});

test("version change clears Chromium cache and service workers exactly once", async (context) => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-renderer-cache-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const electronSession = {
    clearCache: async () => calls.push("cache"),
    clearStorageData: async (options) => calls.push(options),
  };
  await invalidateRendererCacheForVersionChange({
    electronSession,
    userDataPath: root,
    appVersion: "1.0.0",
  });
  calls.length = 0;
  assert.equal(
    await invalidateRendererCacheForVersionChange({
      electronSession,
      userDataPath: root,
      appVersion: "1.1.0",
    }),
    "cleared",
  );
  assert.deepEqual(calls, [
    "cache",
    { storages: ["serviceworkers", "cachestorage"] },
  ]);
  assert.equal(
    await invalidateRendererCacheForVersionChange({
      electronSession,
      userDataPath: root,
      appVersion: "1.1.0",
    }),
    "current",
  );
  assert.equal(calls.length, 2);
});

test("bounded preparation degrades instead of blocking renderer startup", async (context) => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-renderer-cache-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  await invalidateRendererCacheForVersionChange({
    electronSession: {
      clearCache: async () => {},
      clearStorageData: async () => {},
    },
    userDataPath: root,
    appVersion: "1.0.0",
  });
  let expire;
  const failures = [];
  const result = prepareRendererCacheForStartup({
    electronSession: {
      clearCache: () => new Promise(() => {}),
      clearStorageData: async () => {},
    },
    userDataPath: root,
    appVersion: "1.1.0",
    setTimer: (callback) => {
      expire = callback;
      return 1;
    },
    clearTimer: () => undefined,
    onDegraded: (error) => failures.push(error.message),
  });
  expire();
  assert.equal(await result, "degraded");
  assert.deepEqual(failures, ["Renderer cache preparation timed out."]);
});
