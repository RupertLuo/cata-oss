import { afterEach, describe, expect, it, vi } from "vitest";

import {
  openMicrophoneSettings,
  requestMicrophoneAccess,
} from "./microphone-permission";

afterEach(() => vi.unstubAllGlobals());

describe("microphone permission platform adapter", () => {
  it("returns the preload permission result unchanged", async () => {
    const request = vi.fn(async () => ({ status: "restricted" as const }));
    vi.stubGlobal("catalystDesktop", {
      requestMicrophoneAccess: request,
      openMicrophoneSettings: vi.fn(async () => undefined),
    });

    await expect(requestMicrophoneAccess()).resolves.toEqual({ status: "restricted" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("delegates settings opening exactly once", async () => {
    const open = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", {
      requestMicrophoneAccess: vi.fn(async () => ({ status: "granted" as const })),
      openMicrophoneSettings: open,
    });

    await openMicrophoneSettings();

    expect(open).toHaveBeenCalledOnce();
  });

  it("throws the exact sanitized permission diagnostic returned by Electron", async () => {
    vi.stubGlobal("catalystDesktop", {
      requestMicrophoneAccess: vi.fn(async () => ({
        status: "failed" as const,
        code: "microphone_permission_request_failed",
        message: "The microphone permission request failed.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "AVAuthorizationStatusUnavailable",
          rawMessage: "TCC service rejected the microphone query",
        },
      })),
      openMicrophoneSettings: vi.fn(async () => ({ status: "opened" as const })),
    });

    await expect(requestMicrophoneAccess()).rejects.toMatchObject({
      code: "microphone_permission_request_failed",
      message: "The microphone permission request failed.",
      diagnostic: {
        source: "electron",
        rawCode: "AVAuthorizationStatusUnavailable",
        rawMessage: "TCC service rejected the microphone query",
      },
    });
  });
});
