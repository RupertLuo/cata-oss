// Boundary: Renderer long-task observation retains only bounded aggregate numbers.

import { recordRendererObservabilityEvent } from "./observability-events";
import { recordBestEffortFailure } from "./error-diagnostics";

const DEFAULT_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1_000;
const MAX_COUNT = 1_000_000;

interface LongTaskEntry {
  readonly entryType: string;
  readonly duration: number;
}

interface LongTaskEntryList {
  getEntries(): readonly LongTaskEntry[];
}

type LongTaskObserverCallback = (entries: LongTaskEntryList) => void;

interface LongTaskObserver {
  observe(options: { type: "longtask"; buffered: false }): void;
  disconnect(): void;
}

// Kept opaque so browser numeric handles and test/runtime timer objects are both supported.
type IntervalHandle = unknown;

type RecordLongTask = (
  name: "rendererLongTask",
  outcome: "succeeded",
  metrics: { durationMs: number; count: number },
) => void | Promise<unknown>;

export interface RendererLongTaskObserverOptions {
  observerFactory?: (callback: LongTaskObserverCallback) => LongTaskObserver;
  setInterval?: (callback: () => void, intervalMs: number) => IntervalHandle;
  clearInterval?: (handle: IntervalHandle) => void;
  record?: RecordLongTask;
  intervalMs?: number;
}

/**
 * Installs a passive, best-effort observer that emits one bounded aggregate per
 * non-empty window. It intentionally never inspects entry names, attribution,
 * URLs, or any other potentially identifying PerformanceEntry fields.
 */
export function installRendererLongTaskObserver({
  observerFactory,
  setInterval: providedSetInterval,
  clearInterval: providedClearInterval,
  record = recordRendererObservabilityEvent,
  intervalMs = DEFAULT_INTERVAL_MS,
}: RendererLongTaskObserverOptions = {}): () => void {
  if (!observerFactory) {
    try {
      if (typeof globalThis.PerformanceObserver !== "function") return () => undefined;
    } catch (error) {
      // error-policy: best-effort capability detection cannot affect Renderer startup
      recordBestEffortFailure("observability.renderer-long-task.support", error);
      return () => undefined;
    }
  }

  const setIntervalImpl = providedSetInterval
    ?? ((callback: () => void, timeoutMs: number) => globalThis.setInterval(callback, timeoutMs));
  const clearIntervalImpl = providedClearInterval
    ?? ((handle: IntervalHandle) => globalThis.clearInterval(
      handle as ReturnType<typeof globalThis.setInterval>,
    ));

  let count = 0;
  let maxDurationMs = 0;
  let stopped = false;
  let observer: LongTaskObserver | undefined;
  let timer: IntervalHandle | undefined;

  const collect: LongTaskObserverCallback = (list): void => {
    if (stopped) return;
    try {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== "longtask") continue;
        const duration = entry.duration;
        if (!Number.isFinite(duration) || duration < 0) continue;
        count = Math.min(MAX_COUNT, count + 1);
        maxDurationMs = Math.max(
          maxDurationMs,
          Math.min(MAX_DURATION_MS, Math.round(duration)),
        );
      }
    } catch (error) {
      // error-policy: best-effort performance collection cannot affect Renderer work
      recordBestEffortFailure("observability.renderer-long-task.collect", error);
    }
  };

  const flush = (): void => {
    if (stopped || count === 0) return;
    const windowCount = count;
    const windowMaxDurationMs = maxDurationMs;
    count = 0;
    maxDurationMs = 0;
    try {
      const result = record(
        "rendererLongTask",
        "succeeded",
        { durationMs: windowMaxDurationMs, count: windowCount },
      );
      if (result) {
        void result.catch((error) => {
          // error-policy: best-effort aggregate persistence cannot affect Renderer work
          recordBestEffortFailure("observability.renderer-long-task.record-async", error);
        });
      }
    } catch (error) {
      // error-policy: best-effort aggregate persistence cannot affect Renderer work
      recordBestEffortFailure("observability.renderer-long-task.record-sync", error);
    }
  };

  try {
    observer = observerFactory
      ? observerFactory(collect)
      : createPerformanceObserver(collect);
    observer.observe({ type: "longtask", buffered: false });
    timer = setIntervalImpl(flush, boundedInterval(intervalMs));
  } catch (error) {
    stopped = true;
    // error-policy: best-effort observer installation cannot affect Renderer startup
    recordBestEffortFailure("observability.renderer-long-task.install", error);
    try {
      observer?.disconnect();
    } catch (disconnectError) {
      // error-policy: best-effort partial observer cleanup cannot affect Renderer startup
      recordBestEffortFailure(
        "observability.renderer-long-task.install-cleanup",
        disconnectError,
      );
    }
    return () => undefined;
  }

  return (): void => {
    if (stopped) return;
    stopped = true;
    try {
      observer?.disconnect();
    } catch (error) {
      // error-policy: best-effort observer teardown cannot affect Renderer shutdown or reload
      recordBestEffortFailure("observability.renderer-long-task.disconnect", error);
    }
    if (timer !== undefined) {
      try {
        clearIntervalImpl(timer);
      } catch (error) {
        // error-policy: best-effort timer teardown cannot affect Renderer shutdown or reload
        recordBestEffortFailure("observability.renderer-long-task.clear-interval", error);
      }
    }
  };
}

function createPerformanceObserver(callback: LongTaskObserverCallback): LongTaskObserver {
  return new PerformanceObserver((list) => callback(list));
}

function boundedInterval(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_INTERVAL_MS;
  return Math.min(MAX_INTERVAL_MS, Math.max(1, Math.round(value)));
}
