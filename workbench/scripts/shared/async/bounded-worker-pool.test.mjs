import assert from "node:assert/strict";
import test from "node:test";

import { mapBounded } from "./bounded-worker-pool.mjs";

test("mapBounded preserves order while enforcing the concurrency limit", async () => {
  let active = 0;
  let maximum = 0;
  const values = await mapBounded([3, 1, 2, 0], 2, async (value, index) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, value));
    active -= 1;
    return `${index}:${value}`;
  });
  assert.deepEqual(values, ["0:3", "1:1", "2:2", "3:0"]);
  assert.equal(maximum, 2);
});

test("mapBounded validates inputs and rejects worker failures", async () => {
  await assert.rejects(mapBounded([1], 0, async () => 1), /concurrency/i);
  await assert.rejects(mapBounded(null, 1, async () => 1), /items/i);
  await assert.rejects(mapBounded([1, 2], 1, async (value) => {
    if (value === 2) throw new Error("worker failed");
    return value;
  }), /worker failed/i);
});
