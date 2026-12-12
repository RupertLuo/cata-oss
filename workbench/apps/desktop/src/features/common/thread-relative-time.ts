import type { ThreadResource } from "../../local-backend/contracts";

const SECOND_TIMESTAMP_CEILING = 100_000_000_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function normalizeThreadTimestamp(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value < SECOND_TIMESTAMP_CEILING ? value * 1_000 : value;
}

export function latestThreadActivityAt(thread: ThreadResource): number | null {
  const recency = normalizeThreadTimestamp(thread.recencyAt);
  let latest = recency;
  for (const turn of thread.turns) {
    for (const value of [turn.startedAt, turn.completedAt]) {
      const normalized = normalizeThreadTimestamp(value);
      if (normalized !== null && (latest === null || normalized > latest)) {
        latest = normalized;
      }
    }
  }
  return latest ?? normalizeThreadTimestamp(thread.updatedAt);
}

export function formatThreadRelativeTime(timestampMs: number, nowMs: number): string {
  const elapsedMs = Math.max(0, nowMs - timestampMs);
  if (elapsedMs < MINUTE_MS) return "刚刚";
  if (elapsedMs < HOUR_MS) return `${Math.floor(elapsedMs / MINUTE_MS)}分钟前`;
  if (elapsedMs < DAY_MS) return `${Math.floor(elapsedMs / HOUR_MS)}小时前`;
  return `${Math.floor(elapsedMs / DAY_MS)}天前`;
}
