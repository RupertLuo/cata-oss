import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { IntegrationCommandPort } from "../../state/commands/ports";
import type { WorkbenchState, WorkbenchStore } from "../../state/workbench-store";
import type { IntegrationsPageActions } from "./integration-actions";

export interface IntegrationsBinding {
  state: {
    activeThreadId: string | null;
    authorityKey: string;
    catalog: WorkbenchState["integration"]["catalog"];
    draftThread: boolean;
    failure: WorkbenchState["integration"]["failure"];
    mcp: WorkbenchState["integration"]["mcp"];
    mutations: WorkbenchState["integration"]["mutations"];
    pluginGrants: WorkbenchState["integration"]["threadPluginGrants"][string] | null;
    refreshing: boolean;
    skillDefaults: WorkbenchState["integration"]["threadSkillDefaults"][string] | null;
    threadRefreshing: boolean;
  };
  actions: IntegrationsPageActions;
}

export function useIntegrationsBinding(
  store: WorkbenchStore,
  commands: IntegrationCommandPort,
  draftThread: boolean,
): IntegrationsBinding {
  const bindingState = useStore(store, useShallow((state) => {
    const activeThreadId = draftThread ? null : state.activeThreadId;
    return {
      activeThreadId,
      authorityKey: [
        state.serviceInstanceId ?? "",
        state.account.accountEpoch ?? 0,
        state.account.authoritySource ?? "fixture",
        state.account.access,
        state.account.accountId ?? state.account.user?.id ?? "",
      ].join(":"),
      catalog: state.integration.catalog,
      draftThread,
      failure: state.integration.failure,
      mcp: state.integration.mcp,
      mutations: state.integration.mutations,
      pluginGrants: activeThreadId
        ? state.integration.threadPluginGrants[activeThreadId] ?? null
        : null,
      refreshing: state.integration.refreshing,
      skillDefaults: activeThreadId
        ? state.integration.threadSkillDefaults[activeThreadId] ?? null
        : null,
      threadRefreshing: Boolean(
        activeThreadId && state.integration.threadRefreshing[activeThreadId],
      ),
    };
  }));
  const actions = useMemo<IntegrationsPageActions>(() => ({
    onInstallPlugin: (pluginId) =>
      commands.installPlugin(pluginId),
    onReloadMcpServers: () => commands.reloadMcpServers(),
    onRemoveMcpServer: (name) => commands.removeMcpServer(name),
    onSetSkillEnabled: (name, enabled) =>
      commands.setSkillEnabled(name, enabled),
    onStartMcpOauth: (name) => commands.startMcpOauth(name),
    onUninstallPlugin: (pluginId) =>
      commands.uninstallPlugin(pluginId),
    onUpdateThreadPluginGrants: (threadId, grants) =>
      commands.updateThreadPluginGrants(threadId, grants),
    onUpdateThreadSkillDefaults: (threadId, skills) =>
      commands.updateThreadSkillDefaults(threadId, skills),
    onUpsertMcpServer: (name, request) =>
      commands.upsertMcpServer(name, request),
  }), [commands]);

  return useMemo(
    () => ({ actions, state: bindingState }),
    [actions, bindingState],
  );
}
