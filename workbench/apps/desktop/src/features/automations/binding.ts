import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { AutomationDraft } from "../../local-backend/contracts";
import type { AutomationCommandPort } from "../../state/commands/ports";
import {
  selectReadyModel,
  type AutomationSlice,
  type WorkbenchState,
  type WorkbenchStore,
} from "../../state/workbench-store";

export interface AutomationsBinding {
  state: AutomationSlice & {
    defaultDraft: AutomationDraft;
    authorityKey: string;
  };
  actions: {
    cancel(runId: string, automationId: string): Promise<unknown>;
    create(draft: AutomationDraft): Promise<unknown>;
    delete(automationId: string, revision: number): Promise<unknown>;
    loadHistory(automationId: string): Promise<unknown>;
    loadMore(): Promise<unknown>;
    loadMoreRuns(automationId: string): Promise<unknown>;
    pause(automationId: string, revision: number): Promise<unknown>;
    refresh(): Promise<unknown>;
    resume(automationId: string, revision: number): Promise<unknown>;
    run(automationId: string): Promise<unknown>;
    update(
      automationId: string,
      revision: number,
      draft: AutomationDraft,
    ): Promise<unknown>;
  };
}

export function useAutomationsBinding(
  store: WorkbenchStore,
  commands: AutomationCommandPort,
): AutomationsBinding {
  const state = useStore(store, useShallow((current) => ({
    automation: current.automation,
    catalogStatus: current.catalogStatus,
    providerCatalog: current.providerCatalog,
    selectedModelId: current.selectedModelId,
    serviceInstanceId: current.serviceInstanceId,
    account: current.account,
    activeThreadId: current.activeThreadId,
    threads: current.threads,
  })));
  const bindingState = useMemo<AutomationsBinding["state"]>(() => ({
    ...state.automation,
    authorityKey: automationAuthorityKey(state),
    defaultDraft: defaultAutomationDraft(store.getState()),
  }), [state, store]);
  const actions = useMemo<AutomationsBinding["actions"]>(() => ({
    cancel: (runId, automationId) =>
      commands.cancelAutomation(runId, automationId),
    create: (draft) => commands.createAutomation(draft),
    delete: (automationId, revision) =>
      commands.deleteAutomation(automationId, revision),
    loadHistory: (automationId) =>
      commands.loadAutomationRuns(automationId),
    loadMore: () => commands.loadMoreAutomations(),
    loadMoreRuns: (automationId) =>
      commands.loadMoreAutomationRuns(automationId),
    pause: (automationId, revision) =>
      commands.pauseAutomation(automationId, revision),
    refresh: () => commands.refreshAutomations(),
    resume: (automationId, revision) =>
      commands.resumeAutomation(automationId, revision),
    run: (automationId) => commands.runAutomation(automationId),
    update: (automationId, revision, draft) =>
      commands.updateAutomation(automationId, revision, draft),
  }), [commands]);

  return useMemo(
    () => ({ actions, state: bindingState }),
    [actions, bindingState],
  );
}

function automationAuthorityKey(
  state: Pick<WorkbenchState, "account" | "serviceInstanceId">,
): string {
  const account = state.account;
  return `${state.serviceInstanceId ?? ""}\0${account.accountEpoch ?? 0}\0${account.accountId ?? account.user?.id ?? ""}`;
}

export function defaultAutomationDraft(state: WorkbenchState): AutomationDraft {
  const model = selectReadyModel(state);
  const workspace = state.activeThreadId
    ? state.threads[state.activeThreadId]?.cwd
    : undefined;
  return {
    name: "新自动化",
    workspace: workspace ?? "",
    prompt: "",
    model: {
      providerId: model?.providerId ?? "",
      modelId: model?.modelId ?? "",
    },
    permissionProfileId: ":read-only",
    privateSkills: [],
    timeoutSeconds: 600,
    overlapPolicy: "skip",
    maxConcurrency: 1,
    failurePolicy: { kind: "stop" },
    schedule: {
      kind: "once",
      at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };
}
