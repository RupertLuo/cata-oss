// Boundary: auxiliary mode remains conversation scoped.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useAuxiliaryPanel } from "./useAuxiliaryPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useAuxiliaryPanel", () => {
  it("opens only for browser activity owned by the active conversation", () => {
    let emitActivity: ((activity: {
      action: string;
      session: string;
      source?: string;
    }) => void) | undefined;
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        onActivity: vi.fn((listener) => {
          emitActivity = listener;
          return () => undefined;
        }),
      },
    });
    const { result } = renderHook(() => useAuxiliaryPanel({
      active: true,
      conversationId: "thread-b",
    }));

    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "agent",
    }));
    expect(result.current.mode).toBeNull();

    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-b",
      source: "agent",
    }));
    expect(result.current.mode).toBe("browser");
  });

  it("announces every browser auto-open even when browser mode is already active", () => {
    let emitActivity: ((activity: {
      action: string;
      session: string;
      source?: string;
    }) => void) | undefined;
    const onBrowserAutoOpen = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        onActivity: vi.fn((listener) => {
          emitActivity = listener;
          return () => undefined;
        }),
      },
    });
    const { result } = renderHook(() => useAuxiliaryPanel({
      active: true,
      conversationId: "thread-a",
      onBrowserAutoOpen,
    }));

    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "agent",
    }));
    expect(result.current.mode).toBe("browser");
    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "agent",
    }));
    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "page",
    }));

    expect(onBrowserAutoOpen).toHaveBeenCalledTimes(2);
  });

  it("restores only auxiliary mode per conversation", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useAuxiliaryPanel({
        active: true,
        conversationId: id,
      }),
      { initialProps: { id: "a" } },
    );
    act(() => result.current.openMode("browser"));
    act(() => rerender({ id: "b" }));
    expect(result.current.mode).toBeNull();
    act(() => rerender({ id: "a" }));
    expect(result.current.mode).toBe("browser");
    expect(result.current).not.toHaveProperty("previewTarget");
  });

  it("does not undo an explicit preview or close choice for page-driven navigation", () => {
    let emitActivity: ((activity: {
      action: string;
      session: string;
      source?: string;
    }) => void) | undefined;
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        onActivity: vi.fn((listener) => {
          emitActivity = listener;
          return () => undefined;
        }),
      },
    });
    const { result } = renderHook(() => useAuxiliaryPanel({
      active: true,
      conversationId: "thread-a",
    }));

    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "agent",
    }));
    expect(result.current.mode).toBe("browser");

    act(() => result.current.openMode("preview"));
    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "page",
    }));
    expect(result.current.mode).toBe("preview");

    act(() => result.current.closePanel());
    act(() => emitActivity?.({
      action: "navigate",
      session: "catalyst-agent-browser:thread-a",
      source: "page",
    }));
    expect(result.current.mode).toBeNull();
  });


});
