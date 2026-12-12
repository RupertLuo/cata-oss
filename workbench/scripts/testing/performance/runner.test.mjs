import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PERFORMANCE_SEED,
  FaultInjectedFile,
  runStorageFaultScenario,
  seededValues,
  writeFully,
} from "./fixtures.mjs";
import {
  buildReport,
  normalizeProcessMetrics,
  parseArgs,
  writeReportNoClobber,
} from "./runner.mjs";

test("performance arguments require an attempt and select explicit scenarios", () => {
  assert.deepEqual(parseArgs(["--profile", "stress", "--scenario", "documents,event-burst", "--repeat", "2", "--attempt", "7"]), {
    profile: "stress", scenarios: ["documents", "event-burst"], repeat: 2, attempt: 7,
  });
  assert.throws(() => parseArgs([]), /attempt_is_required/u);
  assert.throws(() => parseArgs(["--attempt", "1", "--scenario", "unknown"]), /unknown_performance_scenario/u);
  assert.throws(() => parseArgs(["--attempt", "999999999999999999999"]), /attempt_must_be_a_safe_integer/u);
});

test("synthetic values are fixed-seed and fault writes release their handle", async () => {
  assert.deepEqual(seededValues(8, PERFORMANCE_SEED), seededValues(8, PERFORMANCE_SEED));
  const file = new FaultInjectedFile({ latencyMs: 0, maxWriteBytes: 3 });
  assert.equal(await writeFully(file, Uint8Array.of(1, 2, 3, 4, 5, 6, 7)), 7);
  assert.equal(file.byteLength, 7);
  assert.equal(file.closed, true);

  const full = new FaultInjectedFile({ latencyMs: 0, maxWriteBytes: 3, enospcAfter: 4 });
  await assert.rejects(writeFully(full, Uint8Array.of(1, 2, 3, 4, 5, 6, 7)), { code: "ENOSPC" });
  assert.equal(full.byteLength, 4);
  assert.equal(full.closed, true);
});

test("storage fault scenario exposes the expected ENOSPC result", async () => {
  const result = await runStorageFaultScenario("smoke");
  assert.equal(result.bytesWritten, 256 * 1024);
  assert.equal(result.injectedPartialBytes, Math.floor(result.bytesWritten / 3));
  assert.deepEqual(result.expectedFailure, {
    status: "failed",
    bytesWritten: result.injectedPartialBytes,
    failureCode: "ENOSPC",
  });
});

test("workload process metrics are projected through a content-free allowlist", () => {
  const normalized = normalizeProcessMetrics({
    role: "document-source-test",
    path: "/private/customer.pdf",
    cpu: { userMicroseconds: 1, systemMicroseconds: 2, command: "secret" },
    memory: { rssBytes: 3, heapTotalBytes: 4, heapUsedBytes: Number.NaN },
    eventLoop: { utilization: 0.5, delayMeanNanoseconds: null, delayMaxNanoseconds: 6 },
    io: { filesystemReads: 7, filesystemWrites: 8 },
  });
  assert.deepEqual(Object.keys(normalized), [
    "role", "unavailableReason", "cpu", "memory", "eventLoop", "io",
  ]);
  assert.equal(JSON.stringify(normalized).includes("customer"), false);
  assert.equal(normalized.memory.heapUsedBytes.value, null);
  assert.equal(normalized.memory.heapUsedBytes.unavailableReason, "process_heap_unavailable");
  assert.equal(normalizeProcessMetrics({ role: "unknown-role" }), null);
});

test("v1 report is allowlisted and no-clobber", async () => {
  const usage = { userCPUTime: 1, systemCPUTime: 2, fsRead: 0, fsWrite: 0 };
  const report = buildReport({
    options: { profile: "smoke", scenarios: ["storage-faults"], repeat: 1, attempt: 3 },
    identity: { gitHead: null, performanceSourcesSha256: "a".repeat(64), stableDuringRun: true },
    results: [{
      scenario: "storage-faults", repeat: 1, status: "passed", exitCode: 0, signal: null,
      durationMs: 1, process: { role: "source-runner", unavailableReason: "reported_at_top_level" },
    }],
    startedAt: "2026-01-01T00:00:00.000Z", elapsed: 2, usageBefore: usage, usageAfter: usage,
    memory: { rss: 3, heapTotal: 4, heapUsed: 2 }, eventLoop: { utilization: Number.NaN, delayMean: Number.NaN, delayMax: Number.NaN },
  });
  assert.deepEqual(Object.keys(report), ["schemaVersion", "source", "parameters", "timing", "status", "results", "process"]);
  assert.equal(report.process.eventLoop.utilization.value, null);
  assert.equal(report.process.role, "source-runner");
  assert.equal(report.process.eventLoop.utilization.unavailableReason, "event_loop_utilization_unavailable");
  const serialized = JSON.stringify(report);
  for (const forbidden of ["body", "path", "account", "businessId", "stdout", "stderr"]) {
    assert.equal(serialized.includes(forbidden), false);
  }

  const directory = await mkdtemp(path.join(tmpdir(), "catalyst-performance-report-"));
  try {
    const name = await writeReportNoClobber(report, directory);
    assert.equal(JSON.parse(await readFile(path.join(directory, name), "utf8")).schemaVersion, 1);
    await assert.rejects(writeReportNoClobber(report, directory), { code: "EEXIST" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
