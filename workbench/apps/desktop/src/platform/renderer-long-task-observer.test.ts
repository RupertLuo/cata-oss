import { describe, expect, it, vi } from "vitest";

import { installRendererLongTaskObserver } from "./renderer-long-task-observer";

interface Harness {
  callback: (list: { getEntries(): readonly { entryType: string; duration: number }[] }) => void;
  tick: () => void;
  disconnect: ReturnType<typeof vi.fn>;
  clearInterval: ReturnType<typeof vi.fn>;
  record: ReturnType<typeof vi.fn>;
  stop: () => void;
}

function installHarness(): Harness {
  let callback!: Harness["callback"];
  let tick = (): void => undefined;
  const disconnect = vi.fn();
  const clearInterval = vi.fn();
  const record = vi.fn();
  const observerFactory = vi.fn((next: Harness["callback"]) => {
    callback = next;
    return { observe: vi.fn(), disconnect };
  });
  const stop = installRendererLongTaskObserver({
    observerFactory,
    setInterval: (next, intervalMs) => {
      expect(intervalMs).toBe(30_000);
      tick = next;
      return 17;
    },
    clearInterval,
    record,
  });
  expect(observerFactory.mock.results[0]?.value.observe).toHaveBeenCalledWith({
    type: "longtask",
    buffered: false,
  });
  return { callback, tick, disconnect, clearInterval, record, stop };
}

describe("Renderer long-task observer", () => {
  it("emits only the count and rounded maximum duration for a non-empty window", () => {
    const harness = installHarness();
    const privateEntry = (entryType: string, duration: number) => {
      const entry = { entryType, duration };
      for (const field of ["name", "attribution", "url"]) {
        Object.defineProperty(entry, field, {
          get: () => { throw new Error(`${field} must not be read`); },
        });
      }
      return entry;
    };

    expect(() => harness.callback({
      getEntries: () => [
        privateEntry("longtask", 20.4),
        privateEntry("resource", 9_999),
        privateEntry("longtask", 44.6),
      ],
    })).not.toThrow();

    harness.tick();
    expect(harness.record).toHaveBeenCalledOnce();
    expect(harness.record).toHaveBeenCalledWith(
      "rendererLongTask",
      "succeeded",
      { durationMs: 45, count: 2 },
    );

    harness.tick();
    expect(harness.record).toHaveBeenCalledOnce();
  });

  it("is a no-op when PerformanceObserver is unsupported", () => {
    const setInterval = vi.fn();
    const record = vi.fn();
    const original = globalThis.PerformanceObserver;
    Object.defineProperty(globalThis, "PerformanceObserver", {
      configurable: true,
      value: undefined,
    });
    try {
      const stop = installRendererLongTaskObserver({ setInterval, record });
      expect(() => stop()).not.toThrow();
      expect(setInterval).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, "PerformanceObserver", {
        configurable: true,
        value: original,
      });
    }
  });

  it("contains callback, record, timer, and teardown failures", async () => {
    const harness = installHarness();

    expect(() => harness.callback({
      getEntries: () => { throw new Error("entry list unavailable"); },
    })).not.toThrow();
    harness.record.mockImplementationOnce(() => {
      throw new Error("sink unavailable");
    });
    harness.callback({ getEntries: () => [{ entryType: "longtask", duration: 51 }] });
    expect(() => harness.tick()).not.toThrow();

    harness.record.mockImplementationOnce(() => Promise.reject(new Error("async sink unavailable")));
    harness.callback({ getEntries: () => [{ entryType: "longtask", duration: 52 }] });
    expect(() => harness.tick()).not.toThrow();
    await Promise.resolve();

    harness.disconnect.mockImplementationOnce(() => { throw new Error("disconnect failed"); });
    harness.clearInterval.mockImplementationOnce(() => { throw new Error("clear failed"); });
    expect(() => harness.stop()).not.toThrow();
    expect(() => harness.stop()).not.toThrow();
    expect(harness.disconnect).toHaveBeenCalledOnce();
    expect(harness.clearInterval).toHaveBeenCalledOnce();
  });

  it("disconnects a partial observer when timer setup fails", () => {
    const disconnect = vi.fn();
    let callback: Harness["callback"] | undefined;
    const stop = installRendererLongTaskObserver({
      observerFactory: (next) => {
        callback = next;
        return { observe: vi.fn(), disconnect };
      },
      setInterval: () => { throw new Error("timer unavailable"); },
      record: vi.fn(),
    });

    expect(disconnect).toHaveBeenCalledOnce();
    expect(() => callback?.({
      getEntries: () => [{ entryType: "longtask", duration: 100 }],
    })).not.toThrow();
    expect(() => stop()).not.toThrow();
  });

  it("stops observation and interval teardown exactly once", () => {
    const harness = installHarness();

    harness.stop();
    harness.stop();
    harness.callback({ getEntries: () => [{ entryType: "longtask", duration: 100 }] });
    harness.tick();

    expect(harness.disconnect).toHaveBeenCalledOnce();
    expect(harness.clearInterval).toHaveBeenCalledOnce();
    expect(harness.clearInterval).toHaveBeenCalledWith(17);
    expect(harness.record).not.toHaveBeenCalled();
  });
});
