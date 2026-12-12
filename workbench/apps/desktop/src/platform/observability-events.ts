// Boundary: Renderer observability emits only fixed enums and bounded numbers; Main owns identity and persistence.

import { recordBestEffortFailure } from "./error-diagnostics";

export const RENDERER_OBSERVABILITY_EVENTS = [
  "rendererBootstrap",
  "snapshotHydrate",
  "activeThreadHydrate",
  "eventReplay",
  "businessReady",
  "resync",
  "rendererLongTask",
] as const;

export const RENDERER_OBSERVABILITY_OUTCOMES = [
  "started",
  "succeeded",
  "failed",
  "timeout",
  "resync",
  "stale",
] as const;

export type RendererObservabilityName = typeof RENDERER_OBSERVABILITY_EVENTS[number];
export type RendererObservabilityOutcome = typeof RENDERER_OBSERVABILITY_OUTCOMES[number];

export interface RendererObservabilityRecord {
  schemaVersion: 1;
  name: RendererObservabilityName;
  outcome: RendererObservabilityOutcome;
  durationMs: number;
  count: number;
}

const MAX_DURATION_MS = 24 * 60 * 60 * 1_000;
const MAX_COUNT = 1_000_000;
const EVENTS = new Set<string>(RENDERER_OBSERVABILITY_EVENTS);
const OUTCOMES = new Set<string>(RENDERER_OBSERVABILITY_OUTCOMES);
const KEYS = new Set(["schemaVersion", "name", "outcome", "durationMs", "count"]);

export function recordRendererObservabilityEvent(
  name: RendererObservabilityName,
  outcome: RendererObservabilityOutcome,
  metrics: { durationMs?: number; count?: number } = {},
): void {
  const record: RendererObservabilityRecord = {
    schemaVersion: 1,
    name,
    outcome,
    durationMs: metrics.durationMs ?? 0,
    count: metrics.count ?? 1,
  };
  if (!isRendererObservabilityRecord(record)) return;
  const write = typeof window === "undefined"
    ? undefined
    : window.catalystDesktop?.diagnostics?.event;
  if (!write) return;
  try {
    void write(record).catch((error) => {
      // error-policy: best-effort async Renderer observation cannot replace the business result
      recordBestEffortFailure("observability.renderer-event.async", error);
    });
  } catch (error) {
    // error-policy: best-effort sync Renderer observation cannot replace the business result
    recordBestEffortFailure("observability.renderer-event.sync", error);
  }
}

export function isRendererObservabilityRecord(
  value: unknown,
): value is RendererObservabilityRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  try {
    const keys = Object.keys(record);
    if (keys.length !== KEYS.size || !keys.every((key) => KEYS.has(key))) return false;
  } catch {
    return false;
  }
  return record.schemaVersion === 1
    && typeof record.name === "string"
    && EVENTS.has(record.name)
    && typeof record.outcome === "string"
    && OUTCOMES.has(record.outcome)
    && boundedInteger(record.durationMs, MAX_DURATION_MS)
    && boundedInteger(record.count, MAX_COUNT);
}

function boundedInteger(value: unknown, maximum: number): boolean {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= maximum;
}

export function monotonicDurationMs(startedAt: number, endedAt = performance.now()): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return 0;
  return Math.max(0, Math.min(MAX_DURATION_MS, Math.round(endedAt - startedAt)));
}
