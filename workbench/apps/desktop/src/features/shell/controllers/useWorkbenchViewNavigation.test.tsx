import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useWorkbenchViewNavigation } from "./useWorkbenchViewNavigation";

describe("useWorkbenchViewNavigation", () => {
  it("mounts the homepage on startup and retains it after a legacy library entry", () => {
    const { result } = renderHook(() => useWorkbenchViewNavigation({
      activeThreadId: null, onSelectThread: vi.fn(), initialView: "selectedChannel",
    }));
    expect(result.current.activeView).toBe("selectedChannel");
    expect(result.current.visitedProducts.selectedChannel).toBe(true);
    act(() => result.current.openView("library"));
    act(() => result.current.openView("conversation"));
    expect(result.current.visitedProducts.selectedChannel).toBe(true);
    act(() => result.current.goBack());
    expect(result.current.activeView).toBe("library");
  });
  it("returns a product to the view that opened it", () => {
    const { result } = renderHook(() => useWorkbenchViewNavigation({
      activeThreadId: "thread-1",
      onSelectThread: vi.fn(),
    }));

    act(() => result.current.openView("settings"));
    act(() => result.current.openProduct("meeting"));
    expect(result.current.activeView).toBe("meeting");

    act(() => result.current.closeProduct());
    expect(result.current.activeView).toBe("settings");
  });

  it("keeps visited products mounted after first open", () => {
    const { result } = renderHook(() => useWorkbenchViewNavigation({
      activeThreadId: "thread-1",
      onSelectThread: vi.fn(),
    }));

    expect(result.current.visitedProducts.meeting).toBe(false);
    act(() => result.current.openProduct("meeting"));
    expect(result.current.visitedProducts.meeting).toBe(true);

    act(() => result.current.closeProduct());
    expect(result.current.visitedProducts.meeting).toBe(true);
  });

  it("replays view and conversation history without appending a duplicate entry", () => {
    const onSelectThread = vi.fn();
    const { result, rerender } = renderHook(
      ({ activeThreadId }: { activeThreadId: string }) =>
        useWorkbenchViewNavigation({ activeThreadId, onSelectThread }),
      { initialProps: { activeThreadId: "thread-1" } },
    );

    act(() => result.current.openView("settings"));
    act(() => result.current.openView("conversation"));
    act(() => rerender({ activeThreadId: "thread-2" }));

    act(() => result.current.goBack());
    expect(onSelectThread).toHaveBeenLastCalledWith("thread-1");
    act(() => rerender({ activeThreadId: "thread-1" }));
    expect(result.current.canForward).toBe(true);

    act(() => result.current.goForward());
    expect(onSelectThread).toHaveBeenLastCalledWith("thread-2");
    act(() => rerender({ activeThreadId: "thread-2" }));

    expect(onSelectThread.mock.calls).toEqual([
      ["thread-1"],
      ["thread-2"],
    ]);
    expect(result.current.canForward).toBe(false);
  });
});
