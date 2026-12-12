import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopModelPreparationLifecycle } from "./desktop-model-preparation-lifecycle.mjs";

function lease(release = async () => {}) {
  let released = false;
  return {
    resolution: { components: { funasr: "/models" } },
    get released() {
      return released;
    },
    async release() {
      await release();
      released = true;
    },
  };
}

function createLifecycle(options = {}) {
  return createDesktopModelPreparationLifecycle({
    enabled: true,
    prepareRuntime: async () => lease(),
    prepareConfig: async () => "/prepared/config.json",
    commitConfig: () => {},
    ...options,
  });
}

test("cancellation during config preparation releases the late lease without publishing ready", async () => {
  const config = Promise.withResolvers();
  const configStarted = Promise.withResolvers();
  const states = [];
  const runtimeLease = lease();
  let commits = 0;
  const lifecycle = createLifecycle({
    prepareRuntime: async () => runtimeLease,
    prepareConfig: () => {
      configStarted.resolve();
      return config.promise;
    },
    commitConfig: () => {
      commits += 1;
    },
    publish: (value) => states.push(value.state),
  });
  const preparing = lifecycle.ensurePrepared();
  await configStarted.promise;
  const cancelled = lifecycle.cancel();
  config.resolve("/late/config.json");
  await Promise.all([preparing, cancelled]);
  assert.equal(commits, 0);
  assert.equal(runtimeLease.released, true);
  assert.equal(lifecycle.isPrepared(), false);
  assert.equal(lifecycle.hasActiveLease(), false);
  assert.equal(states.includes("ready"), false);
  assert.deepEqual(lifecycle.current(), { state: "idle" });
});

test("config and cleanup failures retain their lease for a successful release retry", async () => {
  const configError = new Error("config failed");
  const releaseError = new Error("release failed");
  let releases = 0;
  const runtimeLease = lease(async () => {
    if (++releases === 1) throw releaseError;
  });
  const lifecycle = createLifecycle({
    prepareRuntime: async () => runtimeLease,
    prepareConfig: async () => {
      throw configError;
    },
  });
  await assert.rejects(lifecycle.ensurePrepared(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [configError, releaseError]);
    return true;
  });
  assert.equal(lifecycle.isPrepared(), false);
  assert.equal(lifecycle.hasActiveLease(), true);
  await lifecycle.release();
  assert.equal(releases, 2);
  assert.equal(runtimeLease.released, true);
  assert.equal(lifecycle.hasActiveLease(), false);
});

test("coalesces preparation and publishes progress before committing a ready config", async () => {
  const prepared = Promise.withResolvers();
  const events = [];
  let starts = 0;
  let progress;
  const lifecycle = createLifecycle({
    prepareRuntime: ({ signal, onEvent }) => {
      assert.equal(signal.aborted, false);
      starts += 1;
      progress = onEvent;
      return prepared.promise;
    },
    prepareConfig: async (runtimeLease) => {
      assert.equal(runtimeLease.resolution.components.funasr, "/models");
      events.push("configure");
      return "/prepared/config.json";
    },
    commitConfig: (config) => events.push(config),
    publish: (value) => events.push(value.state),
  });
  const first = lifecycle.ensurePrepared();
  assert.strictEqual(lifecycle.ensurePrepared(), first);
  progress({ type: "plan", totalBytes: 12 });
  assert.deepEqual(lifecycle.current(), {
    state: "downloading",
    completedBytes: 0,
    totalBytes: 12,
  });
  prepared.resolve(lease());
  await first;
  await lifecycle.ensureRecoveryPrepared();
  assert.equal(starts, 1);
  assert.equal(lifecycle.isPrepared(), true);
  assert.deepEqual(events, [
    "downloading",
    "downloading",
    "configure",
    "/prepared/config.json",
    "ready",
  ]);
});

test("a cancelled late Runtime lease remains owned when its release fails", async () => {
  const prepared = Promise.withResolvers();
  const releaseError = new Error("cannot release yet");
  let releases = 0;
  let signal;
  let configs = 0;
  const runtimeLease = lease(async () => {
    if (++releases === 1) throw releaseError;
  });
  const lifecycle = createLifecycle({
    prepareRuntime: (options) => {
      signal = options.signal;
      return prepared.promise;
    },
    prepareConfig: async () => {
      configs += 1;
    },
  });
  const preparationFailure = assert.rejects(lifecycle.ensurePrepared(), {
    message: releaseError.message,
  });
  const cancellationFailure = assert.rejects(lifecycle.cancel(), {
    message: releaseError.message,
  });
  assert.equal(signal.aborted, true);
  prepared.resolve(runtimeLease);
  await Promise.all([preparationFailure, cancellationFailure]);
  assert.equal(configs, 0);
  assert.equal(lifecycle.hasActiveLease(), true);
  await lifecycle.release();
  assert.equal(releases, 2);
  assert.equal(lifecycle.hasActiveLease(), false);
});

test("retries residual lease cleanup before starting another preparation", async () => {
  const events = [];
  let releases = 0;
  let configs = 0;
  const firstLease = lease(async () => {
    events.push("release");
    if (++releases === 1) throw new Error("busy");
  });
  let starts = 0;
  const lifecycle = createLifecycle({
    prepareRuntime: async () => {
      events.push("prepare");
      return ++starts === 1 ? firstLease : lease();
    },
    prepareConfig: async () => {
      if (++configs === 1) throw new Error("config failed");
      return "/config.json";
    },
  });
  await assert.rejects(lifecycle.ensurePrepared(), AggregateError);
  await lifecycle.ensureRecoveryPrepared();
  assert.deepEqual(events, ["prepare", "release", "release", "prepare"]);
  assert.equal(firstLease.released, true);
  assert.equal(lifecycle.isPrepared(), true);
});

test("coalesces ready lease release and allows retry after release rejection", async () => {
  const released = Promise.withResolvers();
  let releases = 0;
  const lifecycle = createLifecycle({
    prepareRuntime: async () =>
      lease(async () => {
        if (++releases === 1) return released.promise;
      }),
  });
  await lifecycle.ensurePrepared();
  const first = lifecycle.release();
  assert.strictEqual(lifecycle.release(), first);
  const failure = assert.rejects(first, /busy/u);
  released.reject(new Error("busy"));
  await failure;
  assert.equal(lifecycle.hasActiveLease(), true);
  await lifecycle.release();
  assert.equal(releases, 2);
  assert.equal(lifecycle.isPrepared(), false);
  assert.deepEqual(lifecycle.current(), { state: "idle" });
});

test("recovery readiness rejects a preparation cancelled before acquiring a lease", async () => {
  const prepared = Promise.withResolvers();
  const lifecycle = createLifecycle({ prepareRuntime: () => prepared.promise });
  const readiness = assert.rejects(
    lifecycle.ensureRecoveryPrepared(),
    /without an active lease/u,
  );
  const cancelled = lifecycle.cancel();
  prepared.resolve(lease());
  await Promise.all([readiness, cancelled]);
  assert.equal(lifecycle.hasActiveLease(), false);
});

test("unsupported models stay ready without preparing or configuring anything", async () => {
  const lifecycle = createLifecycle({
    enabled: false,
    prepareRuntime: () => assert.fail("unsupported platform must not prepare"),
    prepareConfig: () => assert.fail("unsupported platform must not configure"),
  });
  await lifecycle.ensurePrepared();
  assert.deepEqual(lifecycle.current(), { state: "ready" });
  assert.equal(lifecycle.hasActiveLease(), false);
});

test("only suppresses Runtime cancellation while quitting", async () => {
  const error = Object.assign(new Error("cancelled"), {
    supportCode: "desktop_runtime_cancelled",
  });
  const quitting = createLifecycle({
    isQuitting: () => true,
    prepareRuntime: async () => {
      throw error;
    },
  });
  await quitting.ensurePrepared();
  const running = createLifecycle({
    prepareRuntime: async () => {
      throw error;
    },
  });
  await assert.rejects(running.ensurePrepared(), {
    supportCode: "desktop_runtime_cancelled",
  });
  assert.deepEqual(running.current(), { state: "failed", retryable: true });
});
