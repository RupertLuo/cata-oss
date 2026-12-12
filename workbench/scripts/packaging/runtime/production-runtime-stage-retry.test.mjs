import assert from "node:assert/strict";
import test from "node:test";

import {
  PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE,
  retryProductionRuntimeStage,
} from "./production-runtime-stage-retry.mjs";

test("retries only the stable production staging download exit code", async () => {
  const statuses = [PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE, PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE, 0];
  const resets = [];
  const waits = [];
  const retries = [];

  const result = await retryProductionRuntimeStage({
    execute: async () => ({ status: statuses.shift(), stdout: "manifest" }),
    resetOutput: async () => { resets.push("reset"); },
    wait: async (milliseconds) => { waits.push(milliseconds); },
    onRetry: (event) => { retries.push(event); },
    delaysMs: [3, 7, 11],
  });

  assert.equal(result.status, 0);
  assert.deepEqual(resets, ["reset", "reset"]);
  assert.deepEqual(waits, [3, 7]);
  assert.deepEqual(retries, [
    { attempt: 1, nextAttempt: 2, delayMs: 3 },
    { attempt: 2, nextAttempt: 3, delayMs: 7 },
  ]);
});

test("returns permanent and exhausted failures without hiding their exit code", async () => {
  let permanentAttempts = 0;
  const permanent = await retryProductionRuntimeStage({
    execute: async () => {
      permanentAttempts += 1;
      return { status: 33 };
    },
    resetOutput: async () => { throw new Error("must not reset"); },
    wait: async () => { throw new Error("must not wait"); },
  });
  assert.equal(permanent.status, 33);
  assert.equal(permanentAttempts, 1);

  let downloadAttempts = 0;
  const exhausted = await retryProductionRuntimeStage({
    execute: async () => {
      downloadAttempts += 1;
      return { status: PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE };
    },
    resetOutput: async () => {},
    wait: async () => {},
    delaysMs: [0, 0],
  });
  assert.equal(exhausted.status, PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE);
  assert.equal(downloadAttempts, 3);
});
