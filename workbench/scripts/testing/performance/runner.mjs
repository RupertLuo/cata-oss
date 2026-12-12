import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PERFORMANCE_SEED, runStorageFaultScenario } from "./fixtures.mjs";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RESULT_ROOT = path.join(REPOSITORY_ROOT, "target/performance-results");
export const SCENARIO_IDS = ["large-history", "event-burst", "storage-faults", "documents", "long-meeting"];
const PROFILE_PARAMETERS = {
  smoke: {
    historyItems: 10_000,
    historyWindows: 200,
    eventCount: 2_000,
    storageBytes: 256 * 1024,
    pdfPages: 40,
    spreadsheetRows: 2_000,
    meetingSegments: 2_000,
  },
  stress: {
    historyItems: 100_000,
    historyWindows: 500,
    eventCount: 25_000,
    storageBytes: 2 * 1024 * 1024,
    pdfPages: 250,
    spreadsheetRows: 20_000,
    meetingSegments: 20_000,
  },
};
const SOURCE_FILES = [
  "scripts/testing/performance/fixtures.mjs",
  "scripts/testing/performance/runner.mjs",
  "apps/desktop/src/test/performance/source-performance.test.ts",
  "apps/desktop/src/test/performance/process-metrics.ts",
  "apps/desktop/src/test/performance/performance-fixtures.ts",
  "apps/desktop/src/test/performance/preview-performance.test.ts",
  "apps/desktop/src/ui/variable-list-virtualizer.ts",
  "apps/desktop/src/test/performance/spreadsheet-parser.ts",
  "crates/local-api/tests/performance_event_burst.rs",
  "crates/local-api/src/events.rs",
  "crates/meeting/tests/performance_long_meeting.rs",
  "crates/meeting/src/live_transcript_store.rs",
  "apps/desktop/package.json",
  "pnpm-lock.yaml",
  "crates/meeting/Cargo.toml",
  "Cargo.lock",
];

function positiveInteger(value, name) {
  if (!/^[1-9][0-9]*$/u.test(value ?? "")) throw new Error(`${name}_must_be_a_positive_integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name}_must_be_a_safe_integer`);
  return parsed;
}

export function parseArgs(argv) {
  const options = { profile: "smoke", repeat: 1, attempt: null, scenarios: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[index + 1];
    if (option === "--profile") {
      if (!new Set(["smoke", "stress"]).has(value)) throw new Error("profile_must_be_smoke_or_stress");
      options.profile = value;
    } else if (option === "--repeat") {
      options.repeat = positiveInteger(value, "repeat");
    } else if (option === "--attempt") {
      options.attempt = positiveInteger(value, "attempt");
    } else if (option === "--scenario") {
      for (const scenario of (value ?? "").split(",").filter(Boolean)) {
        if (!SCENARIO_IDS.includes(scenario)) throw new Error("unknown_performance_scenario");
        if (!options.scenarios.includes(scenario)) options.scenarios.push(scenario);
      }
    } else {
      throw new Error("unknown_performance_option");
    }
    index += 1;
  }
  if (options.attempt === null) throw new Error("attempt_is_required");
  if (options.scenarios.length === 0) options.scenarios = [...SCENARIO_IDS];
  return options;
}

function metric(value, unavailableReason = null) {
  return { value: Number.isFinite(value) ? value : null, unavailableReason: Number.isFinite(value) ? null : unavailableReason };
}

const PROCESS_MARKER = "CATALYST_PERFORMANCE_PROCESS_V1=";
const PROCESS_ROLES = new Set(["renderer-source-test", "document-source-test"]);

export function normalizeProcessMetrics(value) {
  if (!value || !PROCESS_ROLES.has(value.role)) return null;
  return {
    role: value.role,
    unavailableReason: null,
    cpu: {
      userMicroseconds: metric(value.cpu?.userMicroseconds, "process_cpu_unavailable"),
      systemMicroseconds: metric(value.cpu?.systemMicroseconds, "process_cpu_unavailable"),
    },
    memory: {
      rssBytes: metric(value.memory?.rssBytes, "process_rss_unavailable"),
      heapTotalBytes: metric(value.memory?.heapTotalBytes, "process_heap_unavailable"),
      heapUsedBytes: metric(value.memory?.heapUsedBytes, "process_heap_unavailable"),
    },
    eventLoop: {
      utilization: metric(value.eventLoop?.utilization, "event_loop_utilization_unavailable"),
      delayMeanNanoseconds: metric(value.eventLoop?.delayMeanNanoseconds, "event_loop_delay_no_samples"),
      delayMaxNanoseconds: metric(value.eventLoop?.delayMaxNanoseconds, "event_loop_delay_no_samples"),
    },
    io: {
      filesystemReads: metric(value.io?.filesystemReads, "process_io_unavailable"),
      filesystemWrites: metric(value.io?.filesystemWrites, "process_io_unavailable"),
    },
  };
}

function child(command, args, env) {
  return new Promise((resolve) => {
    const process = spawn(command, args, {
      cwd: REPOSITORY_ROOT,
      env: { ...globalThis.process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let processMetrics = null;
    let stdoutBuffer = "";
    process.stdout.setEncoding("utf8");
    process.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const markerAt = line.indexOf(PROCESS_MARKER);
        if (markerAt >= 0) {
          try {
            processMetrics = normalizeProcessMetrics(
              JSON.parse(line.slice(markerAt + PROCESS_MARKER.length)),
            );
          } catch {
            processMetrics = null;
          }
        } else {
          globalThis.process.stdout.write(`${line}\n`);
        }
      }
    });
    process.stderr.pipe(globalThis.process.stderr);
    process.once("error", () => resolve({ exitCode: null, signal: null, processMetrics: null }));
    process.once("exit", (exitCode, signal) => {
      if (stdoutBuffer) globalThis.process.stdout.write(stdoutBuffer);
      resolve({ exitCode, signal, processMetrics });
    });
  });
}

function unavailableProcessMetrics(role, reason) {
  return { role, unavailableReason: reason };
}

async function runScenario(id, profile) {
  const started = performance.now();
  let execution = { exitCode: null, signal: null, processMetrics: null };
  try {
    if (id === "storage-faults") {
      await runStorageFaultScenario(profile);
      execution = { exitCode: 0, signal: null, processMetrics: null };
    } else if (id === "event-burst") {
      execution = await child("cargo", [
        "test", "--locked", "-p", "catalyst-local-api", "--test", "performance_event_burst",
        "synthetic_event_burst_preserves_order_without_theoretical_payload_lag", "--", "--exact",
      ], { CATALYST_PERFORMANCE_PROFILE: profile, CATALYST_PERFORMANCE_SEED: String(PERFORMANCE_SEED) });
    } else if (id === "long-meeting") {
      execution = await child("cargo", [
        "test", "--locked", "-p", "catalyst-meeting", "--test", "performance_long_meeting",
        "long_meeting_sqlite_working_set_is_paged_and_reopenable", "--", "--exact",
      ], { CATALYST_PERFORMANCE_PROFILE: profile, CATALYST_PERFORMANCE_SEED: String(PERFORMANCE_SEED) });
    } else {
      const testFile = id === "documents"
        ? "src/test/performance/preview-performance.test.ts"
        : "src/test/performance/source-performance.test.ts";
      execution = await child("pnpm", [
        "--dir", "apps/desktop", "exec", "vitest", "run", testFile, "--reporter=dot",
      ], { CATALYST_PERFORMANCE_PROFILE: profile, CATALYST_PERFORMANCE_SCENARIO: id, CATALYST_PERFORMANCE_SEED: String(PERFORMANCE_SEED) });
    }
  } catch {
    execution = { exitCode: null, signal: null, processMetrics: null };
  }
  return {
    scenario: id,
    status: execution.exitCode === 0 ? "passed" : "failed",
    exitCode: execution.exitCode,
    signal: execution.signal,
    process: execution.processMetrics ?? unavailableProcessMetrics(
      id === "storage-faults" ? "source-runner" : `${id}-child`,
      id === "storage-faults"
        ? "reported_in_top_level_source_runner_metrics"
        : "child_self_metrics_unavailable",
    ),
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
  };
}

async function sourceIdentity() {
  const hash = createHash("sha256");
  for (const relativePath of SOURCE_FILES) {
    hash.update(relativePath).update("\0").update(await readFile(path.join(REPOSITORY_ROOT, relativePath))).update("\0");
  }
  const head = await new Promise((resolve) => {
    let value = "";
    const process = spawn("git", ["rev-parse", "HEAD"], { cwd: REPOSITORY_ROOT, stdio: ["ignore", "pipe", "ignore"] });
    process.stdout.on("data", (chunk) => { value += chunk; });
    process.once("error", () => resolve(null));
    process.once("exit", (code) => resolve(code === 0 && /^[a-f0-9]{40}\s*$/u.test(value) ? value.trim() : null));
  });
  return { gitHead: head, performanceSourcesSha256: hash.digest("hex") };
}

export function buildReport({ options, identity, results, startedAt, elapsed, usageBefore, usageAfter, memory, eventLoop }) {
  const cpuUser = usageAfter.userCPUTime - usageBefore.userCPUTime;
  const cpuSystem = usageAfter.systemCPUTime - usageBefore.systemCPUTime;
  return {
    schemaVersion: 1,
    source: identity,
    parameters: {
      profile: options.profile,
      scenarios: options.scenarios,
      repeat: options.repeat,
      attempt: options.attempt,
      seed: PERFORMANCE_SEED,
      workloads: PROFILE_PARAMETERS[options.profile],
    },
    timing: { startedAt, durationMs: elapsed },
    status: identity.stableDuringRun && results.every(({ status }) => status === "passed") ? "passed" : "failed",
    results,
    process: {
      role: "source-runner",
      cpu: { userMicroseconds: metric(cpuUser, "process_cpu_unavailable"), systemMicroseconds: metric(cpuSystem, "process_cpu_unavailable") },
      memory: {
        rssBytes: metric(memory.rss, "process_rss_unavailable"),
        heapTotalBytes: metric(memory.heapTotal, "process_heap_unavailable"),
        heapUsedBytes: metric(memory.heapUsed, "process_heap_unavailable"),
      },
      eventLoop: {
        utilization: metric(eventLoop.utilization, "event_loop_utilization_unavailable"),
        delayMeanNanoseconds: metric(eventLoop.delayMean, "event_loop_delay_no_samples"),
        delayMaxNanoseconds: metric(eventLoop.delayMax, "event_loop_delay_no_samples"),
      },
      io: {
        filesystemReads: metric(usageAfter.fsRead - usageBefore.fsRead, "process_io_unavailable"),
        filesystemWrites: metric(usageAfter.fsWrite - usageBefore.fsWrite, "process_io_unavailable"),
      },
    },
  };
}

export async function writeReportNoClobber(report, outputRoot = RESULT_ROOT) {
  await mkdir(outputRoot, { recursive: true });
  const name = `source-performance-v1-${report.parameters.profile}-attempt-${report.parameters.attempt}.json`;
  await writeFile(path.join(outputRoot, name), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return name;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();
  const usageBefore = process.resourceUsage();
  const utilizationBefore = performance.eventLoopUtilization();
  const delayHistogram = monitorEventLoopDelay({ resolution: 20 });
  delayHistogram.enable();
  const identityBefore = await sourceIdentity();
  const results = [];
  for (let repeat = 1; repeat <= options.repeat; repeat += 1) {
    for (const scenario of options.scenarios) {
      const result = await runScenario(scenario, options.profile);
      results.push({ ...result, repeat });
    }
  }
  const identityAfter = await sourceIdentity();
  delayHistogram.disable();
  const usageAfter = process.resourceUsage();
  const utilization = performance.eventLoopUtilization(utilizationBefore);
  const report = buildReport({
    options,
    identity: {
      ...identityBefore,
      stableDuringRun: identityBefore.gitHead === identityAfter.gitHead
        && identityBefore.performanceSourcesSha256 === identityAfter.performanceSourcesSha256,
    },
    results,
    startedAt,
    elapsed: Math.round((performance.now() - wallStart) * 1000) / 1000,
    usageBefore,
    usageAfter,
    memory: process.memoryUsage(),
    eventLoop: { utilization: utilization.utilization, delayMean: delayHistogram.mean, delayMax: delayHistogram.max },
  });
  const name = await writeReportNoClobber(report);
  console.log(`performance report: target/performance-results/${name}`);
  if (report.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`performance runner failed: ${error instanceof Error ? error.message : "unknown_error"}`);
    process.exitCode = 1;
  });
}
