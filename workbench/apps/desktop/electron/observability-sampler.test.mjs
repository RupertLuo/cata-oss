import assert from "node:assert/strict";
import test from "node:test";

import {
  createElectronObservabilitySampler,
  ELECTRON_OBSERVABILITY_DEVELOPMENT_INTERVAL_MS,
  ELECTRON_OBSERVABILITY_PRODUCTION_INTERVAL_MS,
} from "./observability-sampler.mjs";

function fixture({ development = true, record } = {}) {
  const records = [];
  const monotonic = [1_000];
  const cpu = [{ user: 1_000, system: 2_000 }];
  const memory = [];
  const appMetrics = [];
  let callback = null;
  let scheduledInterval = null;
  let unrefCount = 0;
  let clearCount = 0;
  const timer = { unref: () => { unrefCount += 1; } };
  const sampler = createElectronObservabilitySampler({
    development,
    record: record ?? ((name, value) => records.push({ name, value })),
    nowMono: () => monotonic.shift(),
    cpuUsage: () => cpu.shift(),
    memoryUsage: () => memory.shift(),
    appMetrics: () => appMetrics.shift() ?? [],
    setIntervalFn: (fn, intervalMs) => {
      callback = fn;
      scheduledInterval = intervalMs;
      return timer;
    },
    clearIntervalFn: (value) => {
      assert.equal(value, timer);
      clearCount += 1;
    },
  });
  return {
    cpu,
    appMetrics,
    memory,
    monotonic,
    records,
    sampler,
    sample: () => callback(),
    scheduledInterval: () => scheduledInterval,
    unrefCount: () => unrefCount,
    clearCount: () => clearCount,
  };
}

test("samples only fixed Electron metrics at the development interval", () => {
  const current = fixture();
  current.monotonic.push(16_005);
  current.cpu.push({ user: 4_000, system: 5_000 });
  current.memory.push({ rss: 128.4 * 1024 * 1024, heapUsed: 63.6 * 1024 * 1024 });
  current.appMetrics.push([
    { type: "Tab", cpu: { percentCPUUsage: 12.4 }, memory: { workingSetSize: 64 * 1024 } },
    { type: "Utility", cpu: { percentCPUUsage: 2.6 }, memory: { workingSetSize: 16 * 1024 } },
  ]);

  current.sample();

  assert.equal(current.scheduledInterval(), ELECTRON_OBSERVABILITY_DEVELOPMENT_INTERVAL_MS);
  assert.equal(current.unrefCount(), 1);
  assert.deepEqual(current.records, [
    { name: "electronEventLoopLag", value: { durationMs: 5 } },
    { name: "electronCpuTime", value: { durationMs: 6 } },
    { name: "electronRssMiB", value: { count: 128 } },
    { name: "electronHeapUsedMiB", value: { count: 64 } },
    { name: "rendererCpuPercent", value: { count: 12 } },
    { name: "rendererRssMiB", value: { count: 64 } },
    { name: "utilityCpuPercent", value: { count: 3 } },
    { name: "utilityRssMiB", value: { count: 16 } },
  ]);
});

test("uses the production interval and clamps a backward clock to zero lag", () => {
  const current = fixture({ development: false });
  current.monotonic.push(500);
  current.cpu.push({ user: 1_000, system: 2_000 });
  current.memory.push({ rss: 0, heapUsed: 0 });

  current.sample();

  assert.equal(current.sampler.intervalMs, ELECTRON_OBSERVABILITY_PRODUCTION_INTERVAL_MS);
  assert.equal(current.scheduledInterval(), ELECTRON_OBSERVABILITY_PRODUCTION_INTERVAL_MS);
  assert.deepEqual(current.records[0], {
    name: "electronEventLoopLag",
    value: { durationMs: 0 },
  });
});

test("contains probe and record failures without stopping later samples", () => {
  let attempts = 0;
  const current = fixture({
    record: () => {
      attempts += 1;
      throw new Error("diagnostic sink unavailable");
    },
  });
  current.monotonic.push(16_000, 31_000);
  current.cpu.push(
    { user: 2_000, system: 3_000 },
    { user: 3_000, system: 4_000 },
  );
  current.memory.push(
    { rss: 1, heapUsed: 1 },
    { rss: 2, heapUsed: 2 },
  );
  current.appMetrics.push([], []);

  assert.doesNotThrow(() => current.sample());
  assert.doesNotThrow(() => current.sample());
  assert.equal(attempts, 8);

  let failedProbeSample = null;
  const failedProbeSampler = createElectronObservabilitySampler({
    nowMono: () => { throw new Error("clock unavailable"); },
    cpuUsage: () => { throw new Error("cpu unavailable"); },
    memoryUsage: () => { throw new Error("memory unavailable"); },
    appMetrics: () => { throw new Error("app metrics unavailable"); },
    setIntervalFn: (sample) => {
      failedProbeSample = sample;
      return { unref() {} };
    },
  });
  assert.doesNotThrow(() => failedProbeSample());
  failedProbeSampler.stop();

  assert.doesNotThrow(() => createElectronObservabilitySampler({
    setIntervalFn: () => { throw new Error("timer unavailable"); },
  }).stop());
});

test("stop is idempotent and ignores a late timer callback", () => {
  const current = fixture();
  current.sampler.stop();
  current.sampler.stop();
  current.sample();

  assert.equal(current.clearCount(), 1);
  assert.deepEqual(current.records, []);
});

test("caps lag, CPU time, and memory counts to the event schema bounds", () => {
  const current = fixture();
  current.monotonic.push(Number.MAX_SAFE_INTEGER);
  current.cpu.push({ user: Number.MAX_SAFE_INTEGER, system: Number.MAX_SAFE_INTEGER });
  current.memory.push({
    rss: Number.MAX_SAFE_INTEGER,
    heapUsed: Number.MAX_SAFE_INTEGER,
  });

  current.sample();

  assert.deepEqual(current.records, [
    { name: "electronEventLoopLag", value: { durationMs: 86_400_000 } },
    { name: "electronCpuTime", value: { durationMs: 86_400_000 } },
    { name: "electronRssMiB", value: { count: 1_000_000 } },
    { name: "electronHeapUsedMiB", value: { count: 1_000_000 } },
  ]);
});
