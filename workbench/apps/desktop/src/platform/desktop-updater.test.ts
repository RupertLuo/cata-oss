import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelDesktopUpdateInstall,
  checkDesktopUpdate,
  desktopUpdateStatus,
  requestDesktopUpdateInstall,
  watchDesktopUpdate,
} from "./desktop-updater";

describe("desktop updater renderer bridge", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("uses only the argument-free preload surface", async () => {
    const status = vi.fn(async () => ({ state: "ready", version: "0.1.46" } as const));
    const check = vi.fn(async () => undefined);
    const requestInstall = vi.fn(async () => ({
      state: "confirming",
      version: "0.1.46",
      readiness: { schemaVersion: 1, complete: true, categories: [] },
    } as const));
    const cancelInstall = vi.fn(async () => true);
    vi.stubGlobal("catalystDesktop", {
      desktopUpdate: {
        status, check, requestInstall, cancelInstall, onState: vi.fn(),
      },
    });

    await expect(desktopUpdateStatus()).resolves.toEqual({ state: "ready", version: "0.1.46" });
    await checkDesktopUpdate();
    await requestDesktopUpdateInstall();
    await cancelDesktopUpdateInstall();
    expect(status).toHaveBeenCalledWith();
    expect(check).toHaveBeenCalledWith();
    expect(requestInstall).toHaveBeenCalledWith();
    expect(cancelInstall).toHaveBeenCalledWith();
  });

  it("stays idle outside Electron and sanitizes invalid host state", async () => {
    vi.stubGlobal("catalystDesktop", undefined);
    await expect(desktopUpdateStatus()).resolves.toEqual({ state: "idle" });
    await expect(checkDesktopUpdate()).resolves.toBeUndefined();
    await expect(requestDesktopUpdateInstall()).rejects.toThrow("unavailable");

    vi.stubGlobal("catalystDesktop", {
      desktopUpdate: {
        status: async () => ({ state: "ready", version: "../../evil" }),
        check: async () => undefined,
        requestInstall: async () => undefined,
        cancelInstall: async () => true,
        onState: vi.fn(),
      },
    });
    await expect(desktopUpdateStatus()).resolves.toEqual({ state: "failed", retryable: true });
  });

  it("validates subscribed state and returns the preload cleanup", () => {
    let emitState: (state: unknown) => void = () => {};
    const cleanup = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      desktopUpdate: {
        status: vi.fn(),
        check: vi.fn(),
        requestInstall: vi.fn(),
        cancelInstall: vi.fn(),
        onState: vi.fn((callback) => { emitState = callback; return cleanup; }),
      },
    });
    const received: unknown[] = [];
    const unsubscribe = watchDesktopUpdate((state) => received.push(state));
    emitState({ state: "downloading", version: "0.1.46", progressPercent: 47.9 });
    emitState({ state: "ready", version: "https://secret.example" });
    expect(received).toEqual([
      { state: "downloading", version: "0.1.46", progressPercent: 47 },
      { state: "failed", retryable: true },
    ]);
    unsubscribe();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("preserves an unknown install handoff as a frozen host state", async () => {
    vi.stubGlobal("catalystDesktop", {
      desktopUpdate: {
        status: async () => ({ state: "handoffUnknown", version: "0.1.46" }),
        check: vi.fn(),
        requestInstall: vi.fn(),
        cancelInstall: vi.fn(),
        onState: vi.fn(),
      },
    });

    await expect(desktopUpdateStatus()).resolves.toEqual({
      state: "handoffUnknown",
      version: "0.1.46",
    });
  });
});
