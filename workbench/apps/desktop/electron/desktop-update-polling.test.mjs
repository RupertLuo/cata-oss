import assert from "node:assert/strict";
import test from "node:test";

import { startDesktopUpdatePolling } from "./desktop-update-polling.mjs";

test("desktop update polling checks immediately, repeats, and disposes its timer", async () => {
  let tick = null;
  let cleared = null;
  let checks = 0;
  const timer = { unrefCalled: false, unref() { this.unrefCalled = true; } };
  const stop = startDesktopUpdatePolling({
    check: async () => { checks += 1; },
    intervalMs: 42,
    setIntervalImpl(callback, intervalMs) {
      assert.equal(intervalMs, 42);
      tick = callback;
      return timer;
    },
    clearIntervalImpl(value) { cleared = value; },
  });

  await Promise.resolve();
  assert.equal(checks, 1);
  assert.equal(timer.unrefCalled, true);
  tick();
  await Promise.resolve();
  assert.equal(checks, 2);
  stop();
  assert.equal(cleared, timer);
});
