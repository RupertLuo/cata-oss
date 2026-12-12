import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import {
  clampTransferStationPosition,
  readTransferStationPosition,
  useTransferStationPosition,
} from "./useTransferStationPosition";

describe("transfer station position", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 320 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 240 });
  });

  it("clamps every edge using the compact trigger dimensions", () => {
    expect(clampTransferStationPosition(
      { version: 1, x: -100, y: 800 },
      { width: 44, height: 44 },
      { width: 320, height: 240 },
    )).toEqual({ version: 1, x: 14, y: 182 });
  });

  it("uses compact dimensions for default placement and unmeasured clamping", () => {
    const { result } = renderHook(() => useTransferStationPosition());

    expect({ x: result.current.x.get(), y: result.current.y.get() })
      .toEqual({ x: 262, y: 114 });

    act(() => {
      result.current.x.set(999);
      result.current.y.set(999);
      result.current.clamp();
    });
    expect({ x: result.current.x.get(), y: result.current.y.get() })
      .toEqual({ x: 262, y: 182 });
  });

  it("restores only the current finite versioned preference", () => {
    window.localStorage.setItem(
      "catalyst.transfer-station.position.v1",
      JSON.stringify({ version: 1, x: 34, y: 56 }),
    );
    expect(readTransferStationPosition()).toEqual({ version: 1, x: 34, y: 56 });

    window.localStorage.setItem(
      "catalyst.transfer-station.position.v1",
      JSON.stringify({ version: 2, x: 34, y: 56 }),
    );
    expect(readTransferStationPosition()).toBeNull();
  });
});
