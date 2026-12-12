import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TransferStationBinding } from "./types";
import { useTransferStationController } from "./useTransferStationController";
import { initialTransferStationState } from "../../state/transfer-station/state";

afterEach(() => vi.useRealTimers());

function controllerBinding(itemCount: number): TransferStationBinding {
  return {
    state: {
      ...initialTransferStationState(),
      items: Array.from({ length: itemCount }, (_, index) => ({
        id: `item-${index}`,
        sourceKind: "file" as const,
        title: `文件 ${index}`,
        status: "ready" as const,
        error: null,
        createdAt: index,
        updatedAt: index,
      })),
      loadStatus: "ready",
    },
    actions: {
      add: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
      retry: vi.fn(async () => undefined),
      resolve: vi.fn(),
      dismissFailure: vi.fn(),
    },
  };
}

describe("useTransferStationController", () => {
  it("resets open when authoritative membership becomes empty", () => {
    const { result, rerender } = renderHook(
      ({ count }) => useTransferStationController(controllerBinding(count)),
      { initialProps: { count: 1 } },
    );
    act(() => result.current.setOpen(true));
    expect(result.current.open).toBe(true);
    rerender({ count: 0 });
    expect(result.current.open).toBe(false);
  });

  it("suppresses only the click immediately produced by a real move", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useTransferStationController(controllerBinding(1)));
    const movedClick = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };

    act(() => {
      result.current.setOpen(true);
      result.current.markMovementStart();
      result.current.markMovement();
      result.current.finishMovement();
      result.current.suppressTriggerClickAfterMovement(movedClick as never);
    });
    expect(movedClick.preventDefault).toHaveBeenCalledOnce();
    expect(movedClick.stopPropagation).toHaveBeenCalledOnce();
    expect(result.current.open).toBe(true);

    act(() => vi.runAllTimers());
    const laterClick = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    act(() => result.current.suppressTriggerClickAfterMovement(laterClick as never));
    expect(laterClick.preventDefault).not.toHaveBeenCalled();
    expect(laterClick.stopPropagation).not.toHaveBeenCalled();
  });
});
