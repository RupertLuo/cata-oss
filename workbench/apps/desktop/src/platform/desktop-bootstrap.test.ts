import { afterEach, describe, expect, it, vi } from "vitest";

import {
  localBackendStartupStages,
  replaceLocalBackend,
  recoverLocalBackend,
  startLocalBackend,
  subscribeLocalBackendStartupProgress,
} from "./desktop-bootstrap";

afterEach(() => vi.unstubAllGlobals());

describe("localBackendStartupStages", () => {
  it("excludes the Windows-only security stage from macOS progress", () => {
    const stages = localBackendStartupStages("darwin");

    expect(stages).toHaveLength(11);
    expect(stages).not.toContain("securitySetup");
    expect(stages.indexOf("accountSession") + 1).toBe(5);
  });

  it("includes security setup in Windows progress", () => {
    const stages = localBackendStartupStages("win32");

    expect(stages).toHaveLength(12);
    expect(stages.indexOf("securitySetup") + 1).toBe(5);
    expect(stages.indexOf("accountSession") + 1).toBe(6);
  });
});

describe("startLocalBackend", () => {
  it("returns only the stdio bootstrap allowlist without touching browser storage", async () => {
    const bootstrap = {
      apiVersion: "v1" as const,
      address: "stdio.invalid:0",
      serviceInstanceId: "service-1",
      transport: "stdio" as const,
      capabilityToken: "must-not-cross-into-renderer",
    };
    const invoke = vi.fn(async () => bootstrap);

    await expect(startLocalBackend(invoke)).resolves.toEqual({
      apiVersion: "v1",
      address: "stdio.invalid:0",
      serviceInstanceId: "service-1",
      transport: "stdio",
    });
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("start_local_backend");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("rejects a direct TCP bootstrap even when it carries a Local Capability", async () => {
    const invoke = vi.fn(async () => ({
      apiVersion: "v1",
      address: "127.0.0.1:43123",
      serviceInstanceId: "service-tcp",
      capabilityToken: "must-stay-outside-renderer-startup",
      transport: "tcp",
    }));

    await expect(startLocalBackend(invoke)).rejects.toThrow(
      "Cata 本地后端返回了无效的桌面启动信息。",
    );
  });
});

describe("subscribeLocalBackendStartupProgress", () => {
  it("forwards only valid allowlisted progress frames", () => {
    let hostCallback!: (value: unknown) => void;
    const remove = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      onLocalBackendStartupProgress: (callback: (value: unknown) => void) => {
        hostCallback = callback;
        return remove;
      },
    });
    const callback = vi.fn();
    const unsubscribe = subscribeLocalBackendStartupProgress(callback);

    hostCallback({ stage: "settings", sequence: 6, elapsedMs: 900 });
    hostCallback({ stage: "not-a-stage", sequence: 7, elapsedMs: 901 });

    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith({ stage: "settings", sequence: 6, elapsedMs: 900 });
    unsubscribe();
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("replaceLocalBackend", () => {
  it("shuts down the current Local Backend before starting its replacement", async () => {
    const calls: string[] = [];
    const bootstrap = {
      apiVersion: "v1" as const,
      address: "stdio.invalid:0",
      serviceInstanceId: "service-2",
      transport: "stdio" as const,
    };
    const invoke = vi.fn(async (command: string) => {
      calls.push(command);
      return command === "start_local_backend" ? bootstrap : undefined;
    });

    await expect(replaceLocalBackend(invoke)).resolves.toEqual(bootstrap);
    expect(calls).toEqual(["shutdown_local_backend", "start_local_backend"]);
  });
});


describe("recoverLocalBackend", () => {
  it("uses the manual recovery operation and keeps only the bootstrap allowlist", async () => {
    const invoke = vi.fn(async () => ({ apiVersion: "v1", address: "stdio.invalid:0", serviceInstanceId: "new-service", transport: "stdio", capabilityToken: "private" }));
    await expect(recoverLocalBackend(invoke)).resolves.toEqual({ apiVersion: "v1", address: "stdio.invalid:0", serviceInstanceId: "new-service", transport: "stdio" });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("recover_local_backend");
  });
});
