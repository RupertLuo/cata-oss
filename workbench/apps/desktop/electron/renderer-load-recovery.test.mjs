import assert from "node:assert/strict";
import test from "node:test";

import {
  loadRendererFallbackWithTimeout,
  loadRendererWithRecovery,
  MAX_RENDERER_LOAD_ATTEMPTS,
} from "./renderer-load-recovery.mjs";

test("loads the primary renderer on the first attempt", async () => {
  let attempts = 0;
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      attempts += 1;
    },
    loadFallback: async () => assert.fail("fallback must not load"),
  });
  assert.equal(attempts, 1);
  assert.deepEqual(result, { status: "loaded", attempts: 1, failures: [] });
});

test("retries the primary renderer up to three attempts", async () => {
  const failures = [];
  let attempts = 0;
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      attempts += 1;
      if (attempts < MAX_RENDERER_LOAD_ATTEMPTS)
        throw new Error(`attempt-${attempts}`);
    },
    loadFallback: async () => assert.fail("fallback must not load"),
    onAttemptFailure: ({ attempt }) => failures.push(attempt),
  });
  assert.equal(result.status, "loaded");
  assert.equal(result.attempts, 3);
  assert.deepEqual(failures, [1, 2]);
});

test("loads the local fallback after three primary failures", async () => {
  let attempts = 0;
  let fallbackLoads = 0;
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      attempts += 1;
      throw new Error("offline");
    },
    loadFallback: async () => {
      fallbackLoads += 1;
    },
  });
  assert.equal(attempts, 3);
  assert.equal(fallbackLoads, 1);
  assert.equal(result.status, "fallback");
  assert.equal(result.failures.length, 3);
});

test("surfaces all primary failures when the fallback also fails", async () => {
  await assert.rejects(
    loadRendererWithRecovery({
      loadPrimary: async () => {
        throw new Error("primary");
      },
      loadFallback: async () => {
        throw new Error("fallback");
      },
    }),
    (error) => error instanceof AggregateError && error.errors.length === 4,
  );
});

test("diagnostic callback failures never disable recovery", async () => {
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      throw new Error("primary");
    },
    loadFallback: async () => undefined,
    onAttemptFailure: () => {
      throw new Error("diagnostic");
    },
  });
  assert.equal(result.status, "fallback");
});

test("clears renderer cache before each remaining primary attempt", async () => {
  const calls = [];
  const result = await loadRendererWithRecovery({
    loadPrimary: async (attempt) => {
      calls.push(`load:${attempt}`);
      if (attempt < 3) throw new Error("stale cache");
    },
    recoverBeforeRetry: async ({ attempt }) => calls.push(`clear:${attempt}`),
    loadFallback: async () => assert.fail("fallback must not load"),
  });
  assert.equal(result.status, "loaded");
  assert.deepEqual(calls, ["load:1", "clear:1", "load:2", "clear:2", "load:3"]);
});

test("cache-clear failure is best effort and does not consume a load attempt", async () => {
  const recoveryFailures = [];
  let attempts = 0;
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("load");
    },
    recoverBeforeRetry: async () => {
      throw new Error("clear");
    },
    onRecoveryFailure: ({ error }) => recoveryFailures.push(error.message),
    loadFallback: async () => assert.fail("fallback must not load"),
  });
  assert.equal(result.status, "loaded");
  assert.equal(attempts, 2);
  assert.deepEqual(recoveryFailures, ["clear"]);
});

test("a hung cache clear times out without consuming the next load attempt", async () => {
  let attempts = 0;
  const recoveryFailures = [];
  const result = await loadRendererWithRecovery({
    loadPrimary: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("load");
    },
    recoverBeforeRetry: () => new Promise(() => {}),
    recoveryTimeoutMs: 1,
    onRecoveryFailure: ({ error }) => recoveryFailures.push(error.message),
    loadFallback: async () => assert.fail("fallback must not load"),
  });
  assert.equal(result.status, "loaded");
  assert.equal(attempts, 2);
  assert.match(recoveryFailures[0], /timed out/u);
});

test("a hung primary load is stopped before retry and still reaches fallback", async () => {
  let cancelled = 0;
  const result = await loadRendererWithRecovery({
    loadPrimary: () => new Promise(() => {}),
    cancelPrimary: () => {
      cancelled += 1;
    },
    attemptTimeoutMs: 1,
    recoveryTimeoutMs: 1,
    fallbackTimeoutMs: 10,
    loadFallback: async () => undefined,
  });
  assert.equal(result.status, "fallback");
  assert.equal(cancelled, 3);
});

test("a hung standalone fallback is stopped at its deadline", async () => {
  let cancelled = 0;
  await assert.rejects(
    loadRendererFallbackWithTimeout({
      loadFallback: () => new Promise(() => {}),
      cancelFallback: () => {
        cancelled += 1;
      },
      fallbackTimeoutMs: 1,
    }),
    /timed out/u,
  );
  assert.equal(cancelled, 1);
});

test("cancelling an active recovery prevents later reload attempts", async () => {
  let cancelled = false;
  let rejectLoad;
  let attempts = 0;
  const result = loadRendererWithRecovery({
    loadPrimary: () => {
      attempts += 1;
      return new Promise((_resolve, reject) => {
        rejectLoad = reject;
      });
    },
    loadFallback: async () => assert.fail("fallback must not load"),
    isCancelled: () => cancelled,
  });
  await Promise.resolve();
  cancelled = true;
  rejectLoad(new Error("navigation stopped"));

  await assert.rejects(result, (error) => error?.code === "renderer_startup_cancelled");
  assert.equal(attempts, 1);
});
