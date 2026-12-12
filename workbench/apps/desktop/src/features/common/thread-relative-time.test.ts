import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import {
  formatThreadRelativeTime,
  latestThreadActivityAt,
  normalizeThreadTimestamp,
} from "./thread-relative-time";

const thread = (turns: ThreadResource["turns"]): ThreadResource => ({
  id: "thread-1",
  name: "研究报告",
  preview: "",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "D:/work",
  turns,
});

describe("normalizeThreadTimestamp", () => {
  it("normalizes seconds and preserves milliseconds", () => {
    expect(normalizeThreadTimestamp(1_754_000_000)).toBe(1_754_000_000_000);
    expect(normalizeThreadTimestamp(1_754_000_000_123)).toBe(1_754_000_000_123);
  });

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid value %s",
    (value) => expect(normalizeThreadTimestamp(value)).toBeNull(),
  );
});

describe("latestThreadActivityAt", () => {
  it("uses recency instead of an archive restore update time", () => {
    expect(latestThreadActivityAt({
      ...thread([]),
      updatedAt: 1_754_000_020,
      recencyAt: 1_754_000_010,
    })).toBe(1_754_000_010_000);
  });

  it("uses the persisted thread update time when list responses omit turns", () => {
    expect(latestThreadActivityAt({
      ...thread([]),
      updatedAt: 1_754_000_020,
    })).toBe(1_754_000_020_000);
  });

  it("selects the latest start or completion across mixed timestamp units", () => {
    expect(latestThreadActivityAt(thread([
      {
        id: "turn-1",
        state: "completed",
        items: [],
        startedAt: 1_754_000_000,
        completedAt: 1_754_000_010,
      },
      {
        id: "turn-2",
        state: "inProgress",
        items: [],
        startedAt: 1_754_000_020_500,
      },
    ]))).toBe(1_754_000_020_500);
  });

  it("prefers newer turn activity over persisted recency and a maintenance update", () => {
    expect(latestThreadActivityAt({
      ...thread([{
        id: "turn-1",
        state: "completed",
        items: [],
        completedAt: 1_754_000_010,
      }]),
      updatedAt: 1_754_000_020,
      recencyAt: 1_754_000_005,
    })).toBe(1_754_000_010_000);
  });

  it("returns null when no valid activity timestamp exists", () => {
    expect(latestThreadActivityAt(thread([
      { id: "turn-1", state: "completed", items: [], completedAt: 0 },
    ]))).toBeNull();
  });
});

describe("formatThreadRelativeTime", () => {
  const now = 1_800_000_000_000;

  it.each([
    [now + 1_000, "刚刚"],
    [now - 59_999, "刚刚"],
    [now - 60_000, "1分钟前"],
    [now - 59 * 60_000, "59分钟前"],
    [now - 60 * 60_000, "1小时前"],
    [now - 23 * 60 * 60_000, "23小时前"],
    [now - 24 * 60 * 60_000, "1天前"],
    [now - 9 * 24 * 60 * 60_000, "9天前"],
  ])("formats %s as %s", (timestamp, expected) => {
    expect(formatThreadRelativeTime(timestamp, now)).toBe(expected);
  });
});
