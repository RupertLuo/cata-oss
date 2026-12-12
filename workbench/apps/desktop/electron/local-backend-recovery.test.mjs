import assert from "node:assert/strict";
import test from "node:test";

import {
  createLocalBackendRecovery,
  MAX_CRASHES_PER_WINDOW,
  MAX_STARTUP_FAILURES,
} from "./local-backend-recovery.mjs";

function immediateTimers(delays) {
  return {
    setTimer(callback, delay) {
      delays.push(delay);
      queueMicrotask(callback);
      return { unref() {} };
    },
    clearTimer() {},
  };
}

test("recovers with exponential backoff and reloads only after Backend readiness", async () => {
  const delays = [];
  const order = [];
  let starts = 0;
  const recovery = createLocalBackendRecovery({
    start: async () => {
      starts += 1;
      order.push(`start-${starts}`);
      if (starts < 3) throw new Error("not-ready");
    },
    reload: async () => {
      order.push("reload");
    },
    ...immediateTimers(delays),
  });
  const result = await recovery.recoverAfterCrash();
  assert.equal(result.status, "recovered");
  assert.deepEqual(delays, [500, 1_000, 2_000]);
  assert.deepEqual(order, ["start-1", "start-2", "start-3", "reload"]);
});

test("stops after three consecutive startup failures", async () => {
  const delays = [];
  const giveUps = [];
  const recovery = createLocalBackendRecovery({
    start: async () => {
      throw new Error("not-ready");
    },
    reload: async () => assert.fail("must not reload"),
    onGiveUp: (event) => giveUps.push(event),
    ...immediateTimers(delays),
  });
  const result = await recovery.recoverAfterCrash();
  assert.equal(delays.length, MAX_STARTUP_FAILURES);
  assert.equal(result.reason, "startup-failures");
  assert.equal(giveUps.length, 1);
  assert.equal((await recovery.recoverAfterCrash()).reason, "startup-failures");
  assert.equal(delays.length, MAX_STARTUP_FAILURES);
});

test("initial startup failure retries without reloading the waiting renderer", async () => {
  const delays = [];
  let starts = 0;
  let reloads = 0;
  const recovery = createLocalBackendRecovery({
    start: async () => {
      starts += 1;
    },
    reload: async () => {
      reloads += 1;
    },
    ...immediateTimers(delays),
  });

  const result = await recovery.recoverInitialFailure(
    new Error("initial failure"),
  );

  assert.equal(result.status, "recovered");
  assert.deepEqual(delays, [500]);
  assert.equal(starts, 1);
  assert.equal(reloads, 0);
});

test("initial startup stops after three total failures", async () => {
  const delays = [];
  const recovery = createLocalBackendRecovery({
    start: async () => {
      throw new Error("retry failure");
    },
    reload: async () => assert.fail("must not reload"),
    ...immediateTimers(delays),
  });

  const result = await recovery.recoverInitialFailure(
    new Error("initial failure"),
  );

  assert.equal(result.reason, "startup-failures");
  assert.deepEqual(delays, [500, 1_000]);
});

test("a crash during reload starts a new recovery generation", async () => {
  const delays = [];
  let starts = 0;
  let reloads = 0;
  let releaseFirstReload;
  const firstReload = new Promise((resolve) => {
    releaseFirstReload = resolve;
  });
  const recovery = createLocalBackendRecovery({
    start: async () => {
      starts += 1;
    },
    reload: async () => {
      reloads += 1;
      if (reloads === 1) await firstReload;
    },
    ...immediateTimers(delays),
  });
  const result = recovery.recoverAfterCrash();
  await new Promise((resolve) => setImmediate(resolve));
  const concurrent = recovery.recoverAfterCrash();
  releaseFirstReload();
  assert.equal((await result).status, "recovered");
  assert.equal(await concurrent, await result);
  assert.equal(starts, 2);
  assert.equal(reloads, 2);
});

test("stops on the fourth crash inside sixty seconds", async () => {
  let starts = 0;
  let currentTime = 10_000;
  const recovery = createLocalBackendRecovery({
    start: async () => {
      starts += 1;
    },
    reload: async () => undefined,
    now: () => currentTime,
    ...immediateTimers([]),
  });
  for (let crash = 1; crash < MAX_CRASHES_PER_WINDOW; crash += 1) {
    assert.equal((await recovery.recoverAfterCrash()).status, "recovered");
    currentTime += 1_000;
  }
  const result = await recovery.recoverAfterCrash();
  assert.deepEqual(result, { status: "gave-up", reason: "crash-loop" });
  assert.equal(starts, MAX_CRASHES_PER_WINDOW - 1);
});

test("forgets crashes outside the rolling window", async () => {
  let currentTime = 0;
  let starts = 0;
  const recovery = createLocalBackendRecovery({
    start: async () => {
      starts += 1;
    },
    reload: async () => undefined,
    now: () => currentTime,
    ...immediateTimers([]),
  });
  await recovery.recoverAfterCrash();
  currentTime = 61_000;
  await recovery.recoverAfterCrash();
  assert.equal(starts, 2);
});

test("dispose cancels an outstanding retry delay", async () => {
  let scheduled;
  const recovery = createLocalBackendRecovery({
    start: async () => assert.fail("must not start"),
    reload: async () => assert.fail("must not reload"),
    setTimer(callback) {
      scheduled = callback;
      return 1;
    },
    clearTimer() {},
  });
  const result = recovery.recoverAfterCrash();
  recovery.dispose();
  assert.equal((await result).status, "cancelled");
  assert.equal(typeof scheduled, "function");
});

// Core ownership handoff: controlled timers and promises prove no automatic
// restart/reload escapes into a user-requested recovery. No native processes.
test("manual recovery cancels pending backoff and releases automatic admission after failure", async () => {
  let scheduled;
  const delays = [];
  let cleared = 0;
  let starts = 0;
  let reloads = 0;
  const recovery = createLocalBackendRecovery({
    start: async () => { starts += 1; },
    reload: async () => { reloads += 1; },
    setTimer(callback, delay) { scheduled = callback; delays.push(delay); return 1; },
    clearTimer() { cleared += 1; },
  });
  const automatic = recovery.recoverAfterCrash();
  await assert.rejects(recovery.runManualRecovery(async () => {
    assert.equal((await recovery.recoverAfterCrash()).status, "cancelled");
    assert.equal((await recovery.recoverInitialFailure(new Error("manual start failed"))).status, "cancelled");
    assert.equal(starts, 0);
    assert.equal(reloads, 0);
    throw new Error("manual failure");
  }), /manual failure/u);
  assert.equal((await automatic).status, "cancelled");
  assert.equal(cleared, 1);
  const next = recovery.recoverAfterCrash();
  scheduled();
  assert.equal((await next).status, "recovered");
  assert.equal(starts, 1);
  assert.equal(reloads, 1);
  assert.deepEqual(delays, [500, 1_000]);
  recovery.dispose();
});

test("manual recovery waits for an active automatic start and suppresses its reload", async () => {
  let releaseStart;
  let observeStart;
  const entered = new Promise((resolve) => { observeStart = resolve; });
  const pending = new Promise((resolve) => { releaseStart = resolve; });
  let manualStarted = false;
  let reloads = 0;
  const recovery = createLocalBackendRecovery({
    start: async () => { observeStart(); await pending; },
    reload: async () => { reloads += 1; },
    ...immediateTimers([]),
  });
  const automatic = recovery.recoverAfterCrash();
  await entered;
  const manual = recovery.runManualRecovery(async () => { manualStarted = true; return "replacement"; });
  assert.equal(manualStarted, false);
  releaseStart();
  assert.equal(await manual, "replacement");
  assert.equal((await automatic).status, "cancelled");
  assert.equal(manualStarted, true);
  assert.equal(reloads, 0);
  recovery.dispose();
});
