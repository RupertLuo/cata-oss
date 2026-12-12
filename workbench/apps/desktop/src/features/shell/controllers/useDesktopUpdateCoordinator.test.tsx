import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useDesktopUpdateCoordinator } from "./useDesktopUpdateCoordinator";

describe("useDesktopUpdateCoordinator", () => {
  it("always asks Main for authoritative readiness", async () => {
    const requestInstall = vi.fn();
    const { result } = renderHook(() => useDesktopUpdateCoordinator({
      update: { state: "ready", version: "0.2.1" },
      requestInstall,
    }));

    await act(() => result.current.install());

    expect(result.current.deferred).toBe(false);
    expect(result.current.frozen).toBe(false);
    expect(requestInstall).toHaveBeenCalledOnce();
  });

  it("never installs automatically when update state changes", async () => {
    const requestInstall = vi.fn();
    const { result, rerender } = renderHook(
      ({ state }: { state: "ready" | "confirming" }) =>
        useDesktopUpdateCoordinator({
          update: state === "ready"
            ? { state, version: "0.2.1" }
            : {
                state,
                version: "0.2.1",
                readiness: { schemaVersion: 1, complete: true, categories: [] },
              },
          requestInstall,
        }),
      { initialProps: { state: "ready" as "ready" | "confirming" } },
    );

    rerender({ state: "confirming" });

    expect(requestInstall).not.toHaveBeenCalled();
    expect(result.current.deferred).toBe(false);
    expect(result.current.frozen).toBe(false);
  });

  it("does not freeze the shell when readiness request fails", async () => {
    const requestInstall = vi.fn(async () => {
      throw new Error("prepare failed");
    });
    const { result } = renderHook(() => useDesktopUpdateCoordinator({
      update: { state: "ready", version: "0.2.1" },
      requestInstall,
    }));

    await act(() => result.current.install());

    expect(requestInstall).toHaveBeenCalledOnce();
    expect(result.current.frozen).toBe(false);
  });

  it("keeps an unknown install handoff frozen and blocks another install request", async () => {
    const requestInstall = vi.fn();
    const { result } = renderHook(() => useDesktopUpdateCoordinator({
      update: { state: "handoffUnknown", version: "0.2.1" },
      requestInstall,
    }));

    await act(() => result.current.install());

    expect(result.current.frozen).toBe(true);
    expect(requestInstall).not.toHaveBeenCalled();
  });

});
