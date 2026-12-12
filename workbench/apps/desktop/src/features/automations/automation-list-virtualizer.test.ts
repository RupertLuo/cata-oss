import { describe, expect, it, vi } from "vitest";

import {
  computeVirtualWindow,
  pruneVirtualKeyedState,
} from "./automation-list-virtualizer";

describe("automation list virtualizer", () => {
  it("uses measured heights to preserve offsets and bound the rendered window", () => {
    const window = computeVirtualWindow([20, 80, 30, 50, 40], 85, 60, 1);

    expect(window).toMatchObject({ start: 0, end: 5, total: 220 });
    expect(window.offsets).toEqual([0, 20, 100, 130, 180, 220]);
  });

  it("drops measurements, callbacks, and observers for removed keys", () => {
    const disconnect = vi.fn();
    const heights = new Map([["kept", 20], ["removed", 30]]);
    const callbacks = new Map<string, unknown>([["kept", vi.fn()], ["removed", vi.fn()]]);
    const observers = new Map<string, { disconnect(): void }>([
      ["kept", { disconnect: vi.fn() }],
      ["removed", { disconnect }],
    ]);

    pruneVirtualKeyedState(["kept"], heights, callbacks, observers);

    expect([...heights.keys()]).toEqual(["kept"]);
    expect([...callbacks.keys()]).toEqual(["kept"]);
    expect([...observers.keys()]).toEqual(["kept"]);
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
