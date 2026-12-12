import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopOperationalLifecycle } from "./desktop-operational-lifecycle.mjs";

function fixture(overrides = {}) {
  const calls = [];
  const lifecycle = createDesktopOperationalLifecycle({
    acquireResources: async () => {},
    stopPolling: () => calls.push("polling"),
    shutdownLocalBackendProcess: async () => calls.push("backend"),
    cancelDesktopModelsPreparation: async () => calls.push("cancel-models"),
    releaseDesktopRuntimePreparation: async () => calls.push("release-models"),
    recordElectronBestEffortFailure: () => {},
    ...overrides,
  });
  return { lifecycle, calls };
}

test("concurrent shutdown seals admission immediately and closes one generation in order", async () => {
  const { lifecycle, calls } = fixture();
  const resources = await lifecycle.acquire({});
  resources.register("host", () => calls.push("host"));
  const quit = lifecycle.shutdown({ reason: "ordinary-quit" });
  const install = lifecycle.shutdown({
    backendStopped: true,
    reason: "update-handoff",
  });
  assert.equal(quit, install);
  assert.throws(() => lifecycle.requireWork("file-write"), /during shutdown/);
  await quit;
  assert.deepEqual(calls, [
    "polling",
    "backend",
    "cancel-models",
    "release-models",
    "host",
  ]);
  assert.equal(lifecycle.current(), null);
});

test("failed cleanup retains its owner and retries without repeating released resources", async () => {
  const { lifecycle, calls } = fixture();
  const resources = lifecycle.begin();
  let attempts = 0;
  resources.register("retryable", () => {
    if (++attempts === 1) throw new Error("busy");
  });
  resources.register("released", () => calls.push("released"));
  await assert.rejects(lifecycle.shutdown(), AggregateError);
  assert.equal(lifecycle.current(), resources);
  await lifecycle.shutdown({ backendStopped: true });
  assert.equal(attempts, 2);
  assert.equal(calls.filter((call) => call === "released").length, 1);
  assert.equal(lifecycle.current(), null);
});

test("startup rollback preserves acquisition and cleanup failures", async () => {
  const acquisition = new Error("acquisition");
  const cleanup = new Error("cleanup");
  const { lifecycle } = fixture({
    acquireResources: async (resources) => {
      resources.register("host", () => {
        throw cleanup;
      });
      throw acquisition;
    },
  });
  await assert.rejects(lifecycle.acquire({}), (error) => {
    assert.equal(error.errors[0], acquisition);
    assert.equal(error.errors[1].errors[0], cleanup);
    return true;
  });
  assert.equal(lifecycle.current().phase(), "closing");
});

test("completion from an older generation cannot clear its replacement", async () => {
  const deferred = Promise.withResolvers();
  const { lifecycle } = fixture({
    shutdownLocalBackendProcess: () => deferred.promise,
  });
  const old = lifecycle.begin();
  const shutdown = lifecycle.shutdown();
  const next = lifecycle.begin();
  assert.equal(next.generation, old.generation + 1);
  deferred.resolve();
  await shutdown;
  assert.equal(lifecycle.current(), next);
  await lifecycle.shutdown({ backendStopped: true });
});
