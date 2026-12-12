import assert from "node:assert/strict";
import test from "node:test";

import {
  createRendererUnresponsiveRecovery,
  MAX_RENDERER_UNRESPONSIVE_RELOADS,
  RENDERER_UNRESPONSIVE_GRACE_MS,
} from "./renderer-unresponsive-recovery.mjs";

function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimer(callback, delay) {
      pending.push({ callback, delay });
      return pending.length;
    },
    clearTimer() {},
  };
}

test("responsive cancels the ten-second grace without reloading", () => {
  const timers = manualTimers();
  let reloads = 0;
  const recovery = createRendererUnresponsiveRecovery({
    reload: () => {
      reloads += 1;
    },
    ...timers,
  });
  assert.equal(recovery.unresponsive(), true);
  assert.equal(timers.pending[0].delay, RENDERER_UNRESPONSIVE_GRACE_MS);
  assert.equal(recovery.responsive(), true);
  assert.equal(reloads, 0);
});

test("persistent unresponsiveness reloads finitely and then gives up", () => {
  const timers = manualTimers();
  let reloads = 0;
  let giveUps = 0;
  const recovery = createRendererUnresponsiveRecovery({
    reload: () => {
      reloads += 1;
    },
    onGiveUp: () => {
      giveUps += 1;
    },
    ...timers,
  });
  recovery.unresponsive();
  for (let index = 0; index <= MAX_RENDERER_UNRESPONSIVE_RELOADS; index += 1) {
    timers.pending[index].callback();
  }
  assert.equal(reloads, MAX_RENDERER_UNRESPONSIVE_RELOADS);
  assert.equal(giveUps, 1);
  assert.equal(recovery.unresponsive(), false);
});
