import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type {
  McpServerUpsertRequest,
  PluginGrantResource,
  SkillReference,
} from "../../local-backend/contracts";
import type { IntegrationCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useIntegrationsBinding } from "./binding";

describe("useIntegrationsBinding", () => {
  it("does not attribute an unrelated root failure to Integrations", () => {
    const integrationFailure = {
      status: 503, code: "integration_failed", message: "Integration failed.",
      action: null, retryable: true, diagnostic: null,
    };
    const runtime = readyRuntime({}, {
      failure: {
        status: 409, code: "thread_archive_failed", message: "Archive failed.",
        action: null, retryable: null, diagnostic: null,
      },
    }, { failure: integrationFailure });

    const binding = renderHook(() =>
      useIntegrationsBinding(runtime.store, runtime.commands, false));

    expect(binding.result.current.state.failure).toBe(integrationFailure);
    act(() => runtime.store.setState((s) => ({ integration: { ...s.integration, failure: null } })));
    expect(binding.result.current.state.failure).toBeNull();
  });

  it("projects draft and active-thread authority with a stable account-service key", () => {
    const runtime = readyRuntime({}, {
      activeThreadId: "thread-1",
      serviceInstanceId: "service-1",
      account: {
        access: "authenticated",
        accountEpoch: 1,
        authoritySource: "live",
        user: { id: "user-1", name: "User", email: "user@example.com" },
      },
    }, {
      threadSkillDefaults: {
        "thread-1": { threadId: "thread-1", revision: 1, skills: [] },
      },
      threadPluginGrants: {
        "thread-1": { threadId: "thread-1", revision: 2, grants: [] },
      },
      threadRefreshing: { "thread-1": true },
    });

    const draft = renderHook(() =>
      useIntegrationsBinding(runtime.store, runtime.commands, true));
    expect(draft.result.current.state).toMatchObject({
      activeThreadId: null,
      authorityKey: "service-1:1:live:authenticated:user-1",
      draftThread: true,
      pluginGrants: null,
      skillDefaults: null,
      threadRefreshing: false,
    });

    const active = renderHook(() =>
      useIntegrationsBinding(runtime.store, runtime.commands, false));
    expect(active.result.current.state).toMatchObject({
      activeThreadId: "thread-1",
      authorityKey: "service-1:1:live:authenticated:user-1",
      draftThread: false,
      pluginGrants: { threadId: "thread-1", revision: 2 },
      skillDefaults: { threadId: "thread-1", revision: 1 },
      threadRefreshing: true,
    });
  });

  it("maps integration actions directly to runtime commands", async () => {
    const commands = {
      installPlugin: vi.fn(async () => undefined),
      reloadMcpServers: vi.fn(async () => undefined),
      removeMcpServer: vi.fn(async () => undefined),
      setSkillEnabled: vi.fn(async () => undefined),
      startMcpOauth: vi.fn(async () => ({ authorizationUrl: "https://auth" })),
      uninstallPlugin: vi.fn(async () => undefined),
      updateThreadPluginGrants: vi.fn(async () => undefined),
      updateThreadSkillDefaults: vi.fn(async () => undefined),
      upsertMcpServer: vi.fn(async () => undefined),
    };
    const runtime = readyRuntime(commands);
    const { result } = renderHook(() =>
      useIntegrationsBinding(runtime.store, runtime.commands, false));
    const grants: PluginGrantResource[] = [];
    const skills: SkillReference[] = [];
    const request: McpServerUpsertRequest = {
      enabled: true,
      required: false,
      transport: {
        type: "http",
        url: "https://mcp.example.com",
        envHttpHeaders: [],
      },
    };

    await result.current.actions.onInstallPlugin("plugin-1");
    await result.current.actions.onReloadMcpServers();
    await result.current.actions.onRemoveMcpServer("server-1");
    await result.current.actions.onSetSkillEnabled("skill-1", true);
    await result.current.actions.onStartMcpOauth("server-2");
    await result.current.actions.onUninstallPlugin("plugin-2");
    await result.current.actions.onUpdateThreadPluginGrants("thread-1", grants);
    await result.current.actions.onUpdateThreadSkillDefaults("thread-1", skills);
    await result.current.actions.onUpsertMcpServer("server-3", request);

    expect(commands.installPlugin).toHaveBeenCalledWith("plugin-1");
    expect(commands.reloadMcpServers).toHaveBeenCalledOnce();
    expect(commands.removeMcpServer).toHaveBeenCalledWith("server-1");
    expect(commands.setSkillEnabled).toHaveBeenCalledWith("skill-1", true);
    expect(commands.startMcpOauth).toHaveBeenCalledWith("server-2");
    expect(commands.uninstallPlugin).toHaveBeenCalledWith("plugin-2");
    expect(commands.updateThreadPluginGrants).toHaveBeenCalledWith("thread-1", grants);
    expect(commands.updateThreadSkillDefaults).toHaveBeenCalledWith("thread-1", skills);
    expect(commands.upsertMcpServer).toHaveBeenCalledWith("server-3", request);
  });
});

function readyRuntime(
  commands: Record<string, unknown>,
  state: Record<string, unknown> = {},
  integrationOverride: Record<string, unknown> = {},
) {
  const store = createWorkbenchStore();
  store.setState((s) => ({
    ...state,
    integration: { ...s.integration, ...integrationOverride },
  }));
  return { commands: commands as unknown as IntegrationCommandPort, store };
}
