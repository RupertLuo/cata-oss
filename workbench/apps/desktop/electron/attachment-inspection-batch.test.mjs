import assert from "node:assert/strict";
import test from "node:test";

import {
  createAttachmentAdmissionScheduler,
  inspectAttachmentBatch,
} from "./attachment-inspection-batch.mjs";

const failure = {
  code: "attachment_inspect_failed",
  message: "The attachment could not be inspected.",
  diagnostic: {
    source: "electron",
    rawCode: "EACCES",
    rawMessage: "selected attachment was unreadable",
  },
};

test("returns an exact failure when every selected attachment is unreadable", async () => {
  const reports = [];
  const result = await inspectAttachmentBatch(["a", "b"], {
    admit: async () => { throw new Error("unreadable"); },
    materialize: async (value) => value,
    reportFailure: (path) => {
      reports.push(path);
      return failure;
    },
    sizeOf: () => 1,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "attachment_inspect_failed");
  assert.deepEqual(result.diagnostic, failure.diagnostic);
  assert.deepEqual(reports, ["a", "b"]);
});

test("does not disguise a partial inspection as a successful selection", async () => {
  const result = await inspectAttachmentBatch(["ok", "bad"], {
    admit: async (path) => {
      if (path === "bad") throw new Error("unreadable");
      return { path, size: 1 };
    },
    materialize: async () => ({ kind: "file", name: "ok.pdf", path: "/safe/ok.pdf" }),
    reportFailure: () => failure,
    sizeOf: (value) => value.size,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "attachment_inspect_partial_failed");
  assert.deepEqual(result.diagnostic, failure.diagnostic);
});

test("rejects count, individual bytes, and aggregate bytes before materialization", async () => {
  let admits = 0;
  let materializations = 0;
  const options = {
    admit: async (size) => { admits += 1; return { size }; },
    limits: {
      maxAggregateBytes: 5,
      maxConcurrent: 2,
      maxCount: 2,
      maxInFlightBytes: 3,
      maxItemBytes: 3,
    },
    materialize: async (value) => { materializations += 1; return value; },
    reportFailure: () => failure,
    sizeOf: (value) => value.size,
  };

  const count = await inspectAttachmentBatch([1, 1, 1], options);
  assert.equal(count.code, "attachment_count_limit_exceeded");
  assert.equal(admits, 0);

  const item = await inspectAttachmentBatch([4], options);
  assert.equal(item.code, "attachment_size_limit_exceeded");

  const aggregate = await inspectAttachmentBatch([3, 3], options);
  assert.equal(aggregate.code, "attachment_aggregate_size_limit_exceeded");
  assert.equal(materializations, 0);
});

test("bounds materialization by concurrent count and in-flight raw bytes", async () => {
  let activeBytes = 0;
  let activeCount = 0;
  let peakBytes = 0;
  let peakCount = 0;
  const releases = [];
  const operation = (value) => new Promise((resolve) => {
    activeBytes += value.size;
    activeCount += 1;
    peakBytes = Math.max(peakBytes, activeBytes);
    peakCount = Math.max(peakCount, activeCount);
    releases.push(() => {
      activeBytes -= value.size;
      activeCount -= 1;
      resolve(value);
    });
  });
  const pending = inspectAttachmentBatch([2, 2, 2], {
    admit: async (size) => ({ size }),
    limits: {
      maxAggregateBytes: 6,
      maxConcurrent: 2,
      maxCount: 3,
      maxInFlightBytes: 3,
      maxItemBytes: 3,
    },
    materialize: operation,
    reportFailure: () => failure,
    sizeOf: (value) => value.size,
  });

  while (releases.length < 1) await Promise.resolve();
  releases.shift()();
  while (releases.length < 1) await Promise.resolve();
  releases.shift()();
  while (releases.length < 1) await Promise.resolve();
  releases.shift()();
  await pending;

  assert.equal(peakCount, 1);
  assert.equal(peakBytes, 2);
});

test("shares materialization budgets across concurrent batches", async () => {
  const limits = {
    maxAggregateBytes: 8,
    maxConcurrent: 2,
    maxCount: 4,
    maxInFlightBytes: 3,
    maxItemBytes: 3,
  };
  const scheduler = createAttachmentAdmissionScheduler(limits);
  let activeBytes = 0;
  let peakBytes = 0;
  let activeCount = 0;
  let peakCount = 0;
  const releases = [];
  const options = {
    admit: async (size) => ({ size }),
    limits,
    materialize: (value) => new Promise((resolve) => {
      activeBytes += value.size;
      activeCount += 1;
      peakBytes = Math.max(peakBytes, activeBytes);
      peakCount = Math.max(peakCount, activeCount);
      releases.push(() => {
        activeBytes -= value.size;
        activeCount -= 1;
        resolve(value);
      });
    }),
    reportFailure: () => failure,
    scheduler,
    sizeOf: (value) => value.size,
  };

  const first = inspectAttachmentBatch([2, 2], options);
  const second = inspectAttachmentBatch([2, 2], options);
  for (let index = 0; index < 4; index += 1) {
    while (releases.length < 1) await Promise.resolve();
    releases.shift()();
  }
  await Promise.all([first, second]);

  assert.equal(peakCount, 1);
  assert.equal(peakBytes, 2);
});

test("releases shared admission after a rejected operation", async () => {
  const scheduler = createAttachmentAdmissionScheduler({
    maxConcurrent: 1,
    maxInFlightBytes: 1,
  });
  const failed = scheduler.schedule(1, async () => { throw new Error("failed"); });
  const continued = scheduler.schedule(1, async () => "continued");

  await assert.rejects(failed, /failed/u);
  assert.equal(await continued, "continued");
});

test("rejects queued count overflow without running it and recovers after release", async () => {
  const scheduler = createAttachmentAdmissionScheduler({
    maxConcurrent: 1,
    maxInFlightBytes: 10,
    maxQueuedBytes: 10,
    maxQueuedCount: 2,
  });
  let releaseFirst;
  let overflowRuns = 0;
  const first = scheduler.schedule(1, () => new Promise((resolve) => { releaseFirst = resolve; }));
  const second = scheduler.schedule(1, async () => "second");
  const overflow = scheduler.schedule(1, async () => { overflowRuns += 1; });

  await assert.rejects(overflow, (reason) => {
    assert.equal(reason.code, "attachment_admission_overloaded");
    assert.equal(reason.retryable, true);
    return true;
  });
  assert.equal(overflowRuns, 0);
  releaseFirst("first");
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(await scheduler.schedule(1, async () => "recovered"), "recovered");
});

test("rejects retained byte overflow and releases bytes after operation rejection", async () => {
  const scheduler = createAttachmentAdmissionScheduler({
    maxConcurrent: 1,
    maxInFlightBytes: 4,
    maxQueuedBytes: 3,
    maxQueuedCount: 4,
  });
  let releaseFirst;
  let overflowRuns = 0;
  const first = scheduler.schedule(2, () => new Promise((resolve) => { releaseFirst = resolve; }));
  const overflow = scheduler.schedule(2, async () => { overflowRuns += 1; });

  await assert.rejects(overflow, (reason) => reason.code === "attachment_admission_overloaded");
  assert.equal(overflowRuns, 0);
  releaseFirst("first");
  await first;
  await assert.rejects(scheduler.schedule(3, async () => { throw new Error("failed"); }), /failed/u);
  assert.equal(await scheduler.schedule(3, async () => "recovered"), "recovered");
});

test("preserves scheduler overload as the stable batch failure", async () => {
  const scheduler = createAttachmentAdmissionScheduler({
    maxConcurrent: 1,
    maxInFlightBytes: 1,
    maxQueuedBytes: 1,
    maxQueuedCount: 1,
  });
  let releaseAdmission;
  let reports = 0;
  const pending = inspectAttachmentBatch(["first", "overflow"], {
    admit: (path) => path === "first"
      ? new Promise((resolve) => { releaseAdmission = () => resolve({ path, size: 1 }); })
      : Promise.resolve({ path, size: 1 }),
    materialize: async (value) => value,
    reportFailure: () => { reports += 1; return failure; },
    scheduler,
    sizeOf: (value) => value.size,
  });

  while (!releaseAdmission) await Promise.resolve();
  releaseAdmission();
  const result = await pending;
  assert.equal(result.code, "attachment_admission_overloaded");
  assert.equal(result.retryable, true);
  assert.equal(reports, 0);
});
