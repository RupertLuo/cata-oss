import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isRendererObservabilityRecord,
  monotonicDurationMs,
  recordRendererObservabilityEvent,
} from "./observability-events";

describe("Renderer observability events", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts only the versioned enum-and-number schema", () => {
    expect(isRendererObservabilityRecord({
      schemaVersion: 1,
      name: "eventReplay",
      outcome: "succeeded",
      durationMs: 42,
      count: 3,
    })).toBe(true);
    expect(isRendererObservabilityRecord({
      schemaVersion: 1,
      name: "eventReplay",
      outcome: "failed",
      durationMs: 1,
      count: 1,
      message: "C:/customer/secret.txt",
    })).toBe(false);
    expect(isRendererObservabilityRecord({
      schemaVersion: 1,
      name: "eventReplay",
      outcome: "failed",
      durationMs: -1,
      count: 1,
    })).toBe(false);
    expect(isRendererObservabilityRecord({
      schemaVersion: 2,
      name: "eventReplay",
      outcome: "failed",
      durationMs: 1,
      count: 1,
    })).toBe(false);
    expect(isRendererObservabilityRecord({
      schemaVersion: 1,
      name: "rendererBootstrap",
      outcome: "stale",
      durationMs: 5,
      count: 1,
    })).toBe(true);
    expect(isRendererObservabilityRecord({
      schemaVersion: 1,
      name: "rendererLongTask",
      outcome: "succeeded",
      durationMs: 72,
      count: 2,
    })).toBe(true);
  });

  it("contains synchronous and asynchronous bridge failures", async () => {
    const event = vi.fn(() => Promise.reject(new Error("sink unavailable")));
    vi.stubGlobal("window", { catalystDesktop: { diagnostics: { event } } });

    expect(() => recordRendererObservabilityEvent(
      "snapshotHydrate",
      "succeeded",
      { durationMs: 9 },
    )).not.toThrow();
    await Promise.resolve();
    expect(event).toHaveBeenCalledWith({
      schemaVersion: 1,
      name: "snapshotHydrate",
      outcome: "succeeded",
      durationMs: 9,
      count: 1,
    });

    vi.stubGlobal("window", { catalystDesktop: {
      diagnostics: { event: () => { throw new Error("sync sink unavailable"); } },
    } });
    expect(() => recordRendererObservabilityEvent(
      "rendererBootstrap",
      "failed",
    )).not.toThrow();
  });

  it("bounds monotonic durations without using wall clock", () => {
    expect(monotonicDurationMs(10.2, 19.8)).toBe(10);
    expect(monotonicDurationMs(20, 10)).toBe(0);
    expect(monotonicDurationMs(0, Number.POSITIVE_INFINITY)).toBe(0);
  });
});
