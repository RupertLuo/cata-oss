// Boundary: Electron Main-only, low-frequency and content-free resource samples.

import { reportDiagnosticSinkFailure } from "./error-log.mjs";

export const ELECTRON_OBSERVABILITY_DEVELOPMENT_INTERVAL_MS = 15_000;
export const ELECTRON_OBSERVABILITY_PRODUCTION_INTERVAL_MS = 60_000;

const MAX_DURATION_MS = 86_400_000;
const MAX_COUNT = 1_000_000;
const BYTES_PER_MIB = 1024 * 1024;

export function createElectronObservabilitySampler({
  development = false,
  record,
  nowMono = () => performance.now(),
  cpuUsage = process.cpuUsage.bind(process),
  memoryUsage = process.memoryUsage.bind(process),
  appMetrics = () => [],
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const intervalMs = development
    ? ELECTRON_OBSERVABILITY_DEVELOPMENT_INTERVAL_MS
    : ELECTRON_OBSERVABILITY_PRODUCTION_INTERVAL_MS;
  let stopped = false;
  let timer = null;
  let expectedAt = safeNumber(nowMono);
  if (expectedAt !== null) expectedAt += intervalMs;
  let previousCpu = safeCpuUsage(cpuUsage);

  const sample = () => {
    if (stopped) return;

    const actual = safeNumber(nowMono);
    if (actual !== null) {
      if (expectedAt !== null) {
        safeRecord(record, "electronEventLoopLag", {
          durationMs: boundedDuration(actual - expectedAt),
        });
      }
      // Reset the expectation after every valid reading so a delayed or anomalous
      // clock sample cannot be counted repeatedly by later intervals.
      expectedAt = actual + intervalMs;
    }

    const currentCpu = safeCpuUsage(cpuUsage);
    if (currentCpu !== null) {
      if (previousCpu !== null) {
        const elapsedMicros = Math.max(0, currentCpu.user - previousCpu.user)
          + Math.max(0, currentCpu.system - previousCpu.system);
        safeRecord(record, "electronCpuTime", {
          durationMs: boundedDuration(elapsedMicros / 1000),
        });
      }
      previousCpu = currentCpu;
    }

    const memory = safeMemoryUsage(memoryUsage);
    if (memory !== null) {
      safeRecord(record, "electronRssMiB", {
        count: boundedCount(memory.rss / BYTES_PER_MIB),
      });
      safeRecord(record, "electronHeapUsedMiB", {
        count: boundedCount(memory.heapUsed / BYTES_PER_MIB),
      });
    }

    for (const [role, metrics] of Object.entries(safeAppMetrics(appMetrics))) {
      safeRecord(record, `${role}CpuPercent`, { count: boundedCount(metrics.cpuPercent) });
      safeRecord(record, `${role}RssMiB`, { count: boundedCount(metrics.workingSetKiB / 1024) });
    }
  };

  try {
    timer = setIntervalFn(sample, intervalMs);
    safeNoThrow(() => {
      timer?.unref?.();
    });
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.timer-start");
    timer = null;
  }

  return {
    intervalMs,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer === null) return;
      safeNoThrow(() => {
        clearIntervalFn(timer);
      });
      timer = null;
    },
  };
}

function safeNumber(operation) {
  try {
    const value = operation();
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.clock");
    return null;
  }
}

function safeCpuUsage(operation) {
  try {
    const value = operation();
    return validNonNegativeNumber(value?.user) && validNonNegativeNumber(value?.system)
      ? { user: value.user, system: value.system }
      : null;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.cpu");
    return null;
  }
}

function safeMemoryUsage(operation) {
  try {
    const value = operation();
    return validNonNegativeNumber(value?.rss) && validNonNegativeNumber(value?.heapUsed)
      ? { rss: value.rss, heapUsed: value.heapUsed }
      : null;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.memory");
    return null;
  }
}

function safeAppMetrics(operation) {
  try {
    const values = operation();
    if (!Array.isArray(values)) return {};
    const totals = {};
    for (const value of values) {
      const role = value?.type === "Tab" ? "renderer" : value?.type === "Utility" ? "utility" : null;
      const cpuPercent = value?.cpu?.percentCPUUsage;
      const workingSetKiB = value?.memory?.workingSetSize;
      if (role === null || !validNonNegativeNumber(cpuPercent)
        || !validNonNegativeNumber(workingSetKiB)) continue;
      totals[role] ??= { cpuPercent: 0, workingSetKiB: 0 };
      totals[role].cpuPercent += cpuPercent;
      totals[role].workingSetKiB += workingSetKiB;
    }
    return totals;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.app-metrics");
    return {};
  }
}

function safeRecord(record, name, value) {
  try {
    record?.(name, value);
    return true;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.record");
    return false;
  }
}

function safeNoThrow(operation) {
  try {
    operation();
    return true;
  } catch {
    reportDiagnosticSinkFailure("observability.sampler.timer-control");
    return false;
  }
}

function boundedDuration(value) {
  return Math.min(MAX_DURATION_MS, Math.max(0, Math.round(value)));
}

function boundedCount(value) {
  return Math.min(MAX_COUNT, Math.max(0, Math.round(value)));
}

function validNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
