import assert from "node:assert/strict";
import test from "node:test";

import {
  createRendererStartupReadinessRecovery,
  RENDERER_BACKEND_REQUEST_TIMEOUT_MS,
  RENDERER_BUSINESS_READY_TIMEOUT_MS,
} from "./renderer-startup-readiness-recovery.mjs";

function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      pending.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.cleared = true;
    },
  };
}

test("a loaded Renderer that never requests the backend reaches the local fallback", async () => {
  const timers = manualTimers();
  const calls = [];
  let resolveFallback;
  const fallbackReached = new Promise((resolve) => {
    resolveFallback = resolve;
  });
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async (attempt) => {
      calls.push(`load:${attempt}`);
    },
    recoverBeforeRetry: async ({ attempt }) => calls.push(`clear:${attempt}`),
    loadFallback: async () => calls.push("fallback"),
    onFallback: async () => {
      calls.push("degraded");
      resolveFallback();
    },
    onFailure: async (error) => assert.fail(error),
    attemptTimeoutMs: 1,
    recoveryTimeoutMs: 10,
    fallbackTimeoutMs: 100,
    ...timers,
  });

  recovery.rendererLoaded();
  assert.equal(timers.pending[0].delay, RENDERER_BACKEND_REQUEST_TIMEOUT_MS);
  timers.pending[0].callback();
  await fallbackReached;

  assert.deepEqual(calls, [
    "load:1",
    "clear:1",
    "load:2",
    "fallback",
    "degraded",
  ]);
});

test("backend startup hands the watchdog to the business-ready deadline", async () => {
  const timers = manualTimers();
  let recoveries = 0;
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => {
      recoveries += 1;
    },
    loadFallback: async () => assert.fail("fallback must not load"),
    ...timers,
  });

  recovery.rendererLoaded();
  const backendRequestTimer = timers.pending[0];
  recovery.backendStartRequested();
  assert.equal(backendRequestTimer.cleared, true);

  recovery.backendReady();
  const businessReadyTimer = timers.pending[1];
  assert.equal(businessReadyTimer.delay, RENDERER_BUSINESS_READY_TIMEOUT_MS);
  recovery.rendererLoaded();
  assert.equal(timers.pending.length, 2);
  assert.equal(businessReadyTimer.cleared, false);
  recovery.businessReady();
  assert.equal(businessReadyTimer.cleared, true);

  backendRequestTimer.callback();
  businessReadyTimer.callback();
  await Promise.resolve();
  assert.equal(recoveries, 0);
});

test("backend startup cannot hide attempts already consumed by the initial Renderer load", async () => {
  const timers = manualTimers();
  let primaryLoads = 0;
  let resolveFallback;
  const fallbackReached = new Promise((resolve) => {
    resolveFallback = resolve;
  });
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => {
      primaryLoads += 1;
    },
    loadFallback: async () => undefined,
    onFallback: async () => resolveFallback(),
    attemptTimeoutMs: 1,
    ...timers,
  });

  recovery.backendStartRequested();
  recovery.rendererLoaded(3);
  recovery.backendReady();
  timers.pending.at(-1).callback();
  await fallbackReached;

  assert.equal(primaryLoads, 0);
});

test("a terminal backend failure settles startup without entering a reload loop", async () => {
  let reloads = 0;
  let reported = null;
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => {
      reloads += 1;
    },
    loadFallback: async () => assert.fail("fallback must not load"),
    onFailure: async (error, details) => {
      reported = { error, details };
    },
  });
  const error = new Error("backend exhausted its bounded recovery");

  recovery.rendererLoaded();
  recovery.backendStartRequested();
  await recovery.backendFailed(error);

  assert.equal(reloads, 0);
  assert.equal(reported.error, error);
  assert.deepEqual(reported.details, { reason: "backend-failed" });
});

test("a backend request during a readiness reload hands control back to the bounded backend step", async () => {
  const timers = manualTimers();
  let fallbackLoads = 0;
  let recovery;
  recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => {
      recovery.backendStartRequested();
    },
    loadFallback: async () => {
      fallbackLoads += 1;
    },
    ...timers,
  });

  recovery.rendererLoaded();
  timers.pending[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  recovery.backendReady();

  assert.equal(fallbackLoads, 0);
  assert.equal(timers.pending.at(-1).delay, RENDERER_BUSINESS_READY_TIMEOUT_MS);
});

test("readiness recovery never exceeds three total primary loads", async () => {
  const timers = manualTimers();
  let primaryLoads = 0;
  let resolveFallback;
  const fallbackReached = new Promise((resolve) => {
    resolveFallback = resolve;
  });
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => {
      primaryLoads += 1;
    },
    loadFallback: async () => undefined,
    onFallback: async () => resolveFallback(),
    ...timers,
  });

  recovery.rendererLoaded(3);
  timers.pending[0].callback();
  await fallbackReached;

  assert.equal(primaryLoads, 0);
});

test("a failed fallback terminal enters the failure terminal exactly once", async () => {
  const timers = manualTimers();
  const fallbackError = new Error("degraded terminal failed");
  const failures = [];
  const recovery = createRendererStartupReadinessRecovery({
    loadPrimary: async () => undefined,
    loadFallback: async () => undefined,
    onFallback: async () => {
      throw fallbackError;
    },
    onFailure: async (error, details) => {
      failures.push({ error, details });
    },
    ...timers,
  });

  recovery.rendererLoaded(3);
  const fallbackTimer = timers.pending[0];
  fallbackTimer.callback();
  await new Promise((resolve) => setImmediate(resolve));
  fallbackTimer.callback();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(failures, [
    { error: fallbackError, details: { reason: "backend-request" } },
  ]);
  assert.equal(recovery.businessReady(), false);
});
