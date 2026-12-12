import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SettingsResource, SettingsUpdateRequest } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-client";
import type { SettingsCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useSettingsBinding } from "./binding";

describe("useSettingsBinding", () => {
  it("forwards settings and credential actions with their original arguments", async () => {
    const commands = {
      deleteCredential: vi.fn(async () => undefined),
      refreshCatalog: vi.fn(async () => undefined),
      refreshRuntimeDiagnostics: vi.fn(async () => undefined),
      revalidateCredential: vi.fn(async () => undefined),
      storeCredential: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => undefined),
    };
    const runtime = readyRuntime(commands, settings(1));
    const { result } = renderHook(() =>
      useSettingsBinding(runtime.store, runtime.commands));
    const request = updateRequest(1);

    await result.current.actions.deleteCredential("provider-1");
    await result.current.actions.refreshCatalog();
    await result.current.actions.refreshRuntimeDiagnostics();
    await result.current.actions.revalidateCredential("provider-2");
    await result.current.actions.storeCredential("provider-3", "secret");
    await result.current.actions.save(request);

    expect(commands.deleteCredential).toHaveBeenCalledWith("provider-1");
    expect(commands.refreshCatalog).toHaveBeenCalledOnce();
    expect(commands.refreshRuntimeDiagnostics).toHaveBeenCalledOnce();
    expect(commands.revalidateCredential).toHaveBeenCalledWith("provider-2");
    expect(commands.storeCredential).toHaveBeenCalledWith("provider-3", "secret");
    expect(commands.updateSettings).toHaveBeenCalledWith(request);
  });

  it("hydrates and retries a permission default once with the latest revision", async () => {
    const updateSettings = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(409, {
        code: "settings_revision_conflict",
        message: "stale",
      }))
      .mockResolvedValueOnce(undefined);
    const store = createWorkbenchStore();
    store.setState({ settings: settings(1) });
    const hydrate = vi.fn(async () => {
      store.setState({ settings: settings(2) });
    });
    const runtime = {
      commands: { hydrate, updateSettings } as unknown as SettingsCommandPort,
      store,
    };
    const { result } = renderHook(() =>
      useSettingsBinding(store, runtime.commands));

    await result.current.actions.setPermissionDefault({
      mode: "fullAccess",
      dangerousAccessConfirmed: true,
    });

    expect(hydrate).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings.mock.calls.map(([request]) => request.expectedRevision))
      .toEqual([1, 2]);
  });

  it("does not hydrate or retry unrelated settings failures", async () => {
    const failure = new LocalApiError(409, {
      code: "settings_invalid",
      message: "invalid",
    });
    const updateSettings = vi.fn(async () => {
      throw failure;
    });
    const hydrate = vi.fn();
    const runtime = readyRuntime({ hydrate, updateSettings }, settings(1));
    const { result } = renderHook(() =>
      useSettingsBinding(runtime.store, runtime.commands));

    await expect(result.current.actions.setPermissionDefault({
      mode: "fullAccess",
      dangerousAccessConfirmed: true,
    }))
      .rejects.toBe(failure);
    expect(hydrate).not.toHaveBeenCalled();
    expect(updateSettings).toHaveBeenCalledOnce();
  });
});

function readyRuntime(
  commands: Record<string, unknown>,
  currentSettings: SettingsResource,
){
  const store = createWorkbenchStore();
  store.setState({ settings: currentSettings });
  return { commands: commands as unknown as SettingsCommandPort, store };
}

function settings(revision: number): SettingsResource {
  return {
    revision,
    appearance: { theme: "catalyst", language: "zh-CN" },
    privacy: { showReasoning: true },
    permissions: {
      approvalPolicy: "onRequest",
      sandbox: "workspaceWrite",
    },
  };
}

function updateRequest(expectedRevision: number): SettingsUpdateRequest {
  return {
    expectedRevision,
    appearance: { theme: "catalyst", language: "zh-CN" },
    privacy: { showReasoning: true },
    permissions: {
      approvalPolicy: "onRequest",
      sandbox: "workspaceWrite",
    },
    confirmDangerousAccess: false,
  };
}
