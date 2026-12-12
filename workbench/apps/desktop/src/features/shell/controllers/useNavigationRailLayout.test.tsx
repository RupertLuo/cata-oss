import { act, renderHook } from "@testing-library/react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_NAVIGATION_RAIL_WIDTH,
  NAVIGATION_RAIL_COLLAPSE_THRESHOLD,
} from "../../workspace/navigation-rail-width";
import { useNavigationRailLayout } from "./useNavigationRailLayout";

const STORAGE_KEY = "catalyst.navigation-rail.width.v1";

afterEach(() => localStorage.clear());

describe("useNavigationRailLayout", () => {
  it("collapses below the threshold and does not persist the transient width", () => {
    const { result } = renderHook(() => useNavigationRailLayout());

    act(() => result.current.startResize(resizeStartEvent()));
    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", {
        clientX: NAVIGATION_RAIL_COLLAPSE_THRESHOLD,
      }));
    });
    expect(result.current.collapsed).toBe(true);

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup", {
        clientX: NAVIGATION_RAIL_COLLAPSE_THRESHOLD,
      }));
    });
    expect(result.current.collapsed).toBe(true);
    expect(result.current.resizing).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("clamps and persists the final width on pointerup", () => {
    const { result } = renderHook(() => useNavigationRailLayout());

    act(() => result.current.startResize(resizeStartEvent()));
    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 800 }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: 800 }));
    });

    expect(result.current.width).toBe(MAX_NAVIGATION_RAIL_WIDTH);
    expect(result.current.collapsed).toBe(false);
    expect(result.current.resizing).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(String(MAX_NAVIGATION_RAIL_WIDTH));
  });

  it("removes global pointer listeners on unmount", () => {
    const addEventListener = vi.spyOn(window, "addEventListener");
    const removeEventListener = vi.spyOn(window, "removeEventListener");
    const { result, unmount } = renderHook(() => useNavigationRailLayout());

    act(() => result.current.startResize(resizeStartEvent()));
    const pointerMoveListener = addEventListener.mock.calls
      .find(([type]) => type === "pointermove")?.[1];
    const pointerUpListener = addEventListener.mock.calls
      .find(([type]) => type === "pointerup")?.[1];

    unmount();

    expect(removeEventListener).toHaveBeenCalledWith("pointermove", pointerMoveListener);
    expect(removeEventListener).toHaveBeenCalledWith("pointerup", pointerUpListener);
  });
});

function resizeStartEvent(): ReactPointerEvent<HTMLDivElement> {
  const currentTarget = document.createElement("div");
  currentTarget.setPointerCapture = vi.fn();
  return {
    currentTarget,
    pointerId: 1,
    preventDefault: vi.fn(),
  } as unknown as ReactPointerEvent<HTMLDivElement>;
}
