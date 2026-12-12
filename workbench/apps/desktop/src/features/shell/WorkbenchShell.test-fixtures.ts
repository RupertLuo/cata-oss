// Test fixture owner: Shell presentation consumers; each call creates typed binding/actions.
// Consumers own state samples, DOM cleanup and completion promises; no legacy props or production hooks.
// Trigger: shared fixture or binding contract changes; run its presentation consumers plus binding.test.tsx.
// Consumer authority is the actual imports, not a copied list; currently eight test files:
// rg -l 'from "./WorkbenchShell.test-fixtures"' apps/desktop/src/features/shell --glob '*.test.tsx'
// Minimum consumer entry (root cwd; validate the actual eight Test Files, never accept zero):
// pnpm --dir apps/desktop exec vitest related --run --no-passWithNoTests src/features/shell/WorkbenchShell.test-fixtures.ts
// Production subscriptions/argument adaptation have a separate owner, so also run:
// pnpm --dir apps/desktop exec vitest run src/features/shell/binding.test.tsx
// Consumers are core regressions; their headers own specific interaction/rendering proof boundaries.
// This fixture supplies typed samples, not production binding, Backend/native authority or actual CSS geometry.

import { vi } from "vitest";

import {
  SelectedChannelFeature,
  type SelectedChannelFeatureBinding,
} from "../selected-channel/SelectedChannelFeature";
import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import { ResearchRepositoryFeature } from "../research-repository/ResearchRepositoryFeature";
import {
  MeetingFeature,
  type MeetingFeatureBinding,
} from "../meeting/MeetingFeature";
import {
  initialWorkbenchState,
  selectComposerModels,
  selectFeatureModel,
  selectReadyModel,
  type WorkbenchState,
} from "../../state/workbench-store";
import { openArtifactPath } from "../../platform/artifact-open";
import { openProjectFile } from "../../platform/project-files";
import { inspectProjectRoot } from "../../platform/project-root";
import type { ConversationBinding } from "../conversation/binding";
import type { WorkspaceBinding } from "../workspace/binding";
import type { SettingsBinding } from "../settings/binding";
import type { AutomationsBinding } from "../automations/binding";
import { defaultAutomationDraft } from "../automations/binding";
import type { IntegrationsBinding } from "../integrations/binding";
import { selectPptProModels } from "../ppt-pro/ppt-pro-model-options";
import type { PptProBinding } from "../ppt-pro/binding";
import type { ShellBinding } from "./binding";
import type { TransferStationBinding } from "../transfer-station";

export const readyModelState = {
  catalogStatus: "ready" as const,
  selectedModelId: "deepseek/deepseek-v4-pro",
  providerCatalog: {
    defaultModel: "deepseek/deepseek-v4-pro",
    modelProviders: [
      {
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          {
            id: "deepseek/deepseek-v4-pro",
            displayName: "DeepSeek V4 Pro",
            reserved: false,
          },
        ],
      },
    ],
    searchServices: [],
  },
};

export function selectedChannelBinding(
  homeLoad = vi.fn(async () => undefined),
): SelectedChannelFeatureBinding {
  const state = initialWorkbenchState().selectedChannel;
  return {
    authorityKey: "service-fixture:1:active:account-fixture",
    home: {
      state: state.home,
      actions: {
        delete: vi.fn(),
        guideTurn: vi.fn(),
        load: homeLoad,
        newDraft: vi.fn(),
        rename: vi.fn(),
        rerun: vi.fn(),
        select: vi.fn(),
        start: vi.fn(),
        startSideConversation: vi.fn(),
        startSideTurn: vi.fn(),
        startTurn: vi.fn(),
      },
    },
    followedCompanies: {
      state: state.followedCompanies,
      actions: {
        checkLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        confirm: vi.fn(),
        finishLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        load: vi.fn(async () => undefined),
        loadMoreCompanies: vi.fn(),
        loadMoreEvents: vi.fn(),
        loadCompany: vi.fn(),
        loadModuleRows: vi.fn(),
        prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        resumeUpdate: vi.fn(),
        search: vi.fn(async () => ({ searchSessionId: "search", groups: [] })),
        startUpdate: vi.fn(),
        stopUpdate: vi.fn(),
        unfollow: vi.fn(),
      },
    },
    rss: {
      state: state.rss,
      actions: {
        load: vi.fn(async () => undefined),
        loadMore: vi.fn(),
        setCategory: vi.fn(),
        setSourceGroup: vi.fn(),
      },
    },
    wechat: {
      state: state.wechat,
      actions: {
        assignCategory: vi.fn(),
        createCategory: vi.fn(),
        deleteCategory: vi.fn(),
        downloadArticle: vi.fn(async () => {
          throw new Error("unused");
        }),
        loadAccountAvatar: vi.fn(),
        loadContent: vi.fn(async () => ({ html: "" })),
        load: vi.fn(async () => undefined),
        loadMore: vi.fn(),
        loadSearchAvatar: vi.fn(),
        reorderCategories: vi.fn(),
        searchAccounts: vi.fn(),
        setAllSubscriptions: vi.fn(),
        setFilters: vi.fn(),
        setSubscription: vi.fn(),
        subscribe: vi.fn(),
        submitArticleLink: vi.fn(),
        unsubscribeHubSource: vi.fn(),
        markSubscriptionNotificationSeen: vi.fn(),
        dismissSubscriptionToast: vi.fn(),
        updateCategory: vi.fn(),
      },
    },
  };
}

export function selectedChannelConversation(): SelectedChannelConversationBinding {
  return {
    capabilities: [],
    interactions: [],
    models: [
      {
        displayName: "DeepSeek V4 Pro",
        modelId: "deepseek/deepseek-v4-pro",
        modelProvider: "catalyst",
        providerDisplayName: "DeepSeek",
        providerId: "deepseek",
      },
    ],
    onInterrupt: vi.fn(),
    onPrewarm: vi.fn(async () => undefined),
    onRespond: vi.fn(async () => undefined),
    onSelectModel: vi.fn(),
    onSelectReasoningEffort: vi.fn(),
    selectedModelId: "deepseek/deepseek-v4-pro",
    settings: null,
    threads: {},
  };
}

export const selectedChannelLoader = () =>
  Promise.resolve({ default: SelectedChannelFeature });

export const researchRepositoryLoader = () =>
  Promise.resolve({ default: ResearchRepositoryFeature });

export const meetingLoader = () => Promise.resolve({ default: MeetingFeature });

export function meetingBinding(
  visit = vi.fn(async () => undefined),
): MeetingFeatureBinding {
  return {
    state: initialWorkbenchState().meeting,
    actions: {
      abandonJob: vi.fn(),
      addSources: vi.fn(),
      clearSelection: vi.fn(),
      confirmSources: vi.fn(),
      continueJob: vi.fn(),
      editMinutes: vi.fn(),
      generate: vi.fn(),
      import: vi.fn(),
      pauseLive: vi.fn(),
      permanentlyDelete: vi.fn(),
      removeSource: vi.fn(),
      rename: vi.fn(),
      replyJob: vi.fn(),
      restore: vi.fn(),
      resumeLive: vi.fn(),
      retryLiveSave: vi.fn(),
      select: vi.fn(),
      setQuery: vi.fn(),
      setTrash: vi.fn(),
      startLive: vi.fn(),
      stopJob: vi.fn(),
      stopLive: vi.fn(),
      trash: vi.fn(),
      visit,
    },
  };
}

export { MeetingFeature };

export interface ShellFixtureActions {
  conversation?: Partial<ConversationBinding["actions"]>;
  workspace?: Partial<WorkspaceBinding["actions"]>;
  settings?: Partial<SettingsBinding["actions"]>;
  automations?: Partial<AutomationsBinding["actions"]>;
  integrations?: Partial<IntegrationsBinding["actions"]>;
  pptPro?: Partial<PptProBinding["actions"]>;
  shell?: Partial<ShellBinding["actions"]>;
  transferStation?: Partial<TransferStationBinding["actions"]>;
}

// Presentation fixtures own only hand-built bindings, without production hooks or host lifecycles.
export function shellBindings(
  state: WorkbenchState,
  draftThread = false,
  actions: ShellFixtureActions = {},
) {
  const conversation: ConversationBinding = {
    state: {
      activeThreadId: state.activeThreadId,
      capabilities: state.capabilities,
      compactingThreadIds: state.compactingThreadIds,
      contextUsageByThread: state.contextUsageByThread,
      discardedGuidanceRevision: state.discardedGuidanceRevision,
      retiredThreadIds: state.retiredThreadIds,
      discardedGuidance: state.discardedGuidance,
      draft: draftThread,
      failure: state.failure,
      historyRerunBySource: state.historyRerunBySource,
      threadHistoryByThread: state.threadHistoryByThread,
      interactions: state.interactions,
      models: selectComposerModels(state),
      selectedModelId: selectReadyModel(state)?.modelId ?? null,
      settings: state.settings,
      threads: state.threads,
    },
    actions: {
      compact: vi.fn<ConversationBinding["actions"]["compact"]>(),
      deleteThread: vi.fn<ConversationBinding["actions"]["deleteThread"]>(),
      downloadArtifact:
        vi.fn<ConversationBinding["actions"]["downloadArtifact"]>(),
      forkThread: vi.fn<ConversationBinding["actions"]["forkThread"]>(),
      guideFollowUp: vi.fn<ConversationBinding["actions"]["guideFollowUp"]>(),
      resendDiscardedGuidance: vi.fn(async () => undefined),
      dismissDiscardedGuidance: vi.fn(),
      historicalRerun:
        vi.fn<ConversationBinding["actions"]["historicalRerun"]>(),
      interrupt: vi.fn<ConversationBinding["actions"]["interrupt"]>(),
      launch: vi.fn<ConversationBinding["actions"]["launch"]>(),
      listArtifacts: vi.fn(async () => ({ data: [] })),
      loadOlderThreadHistory: vi.fn(async () => undefined),
      newThread: vi.fn<ConversationBinding["actions"]["newThread"]>(),
      prewarm: vi.fn(async () => undefined),
      respond: vi.fn(async () => undefined),
      selectModel: vi.fn<ConversationBinding["actions"]["selectModel"]>(),
      selectReasoningEffort:
        vi.fn<ConversationBinding["actions"]["selectReasoningEffort"]>(),
      selectThreadModel:
        vi.fn<ConversationBinding["actions"]["selectThreadModel"]>(),
      selectThreadReasoningEffort:
        vi.fn<ConversationBinding["actions"]["selectThreadReasoningEffort"]>(),
      selectThread: vi.fn<ConversationBinding["actions"]["selectThread"]>(),
      send: vi.fn<ConversationBinding["actions"]["send"]>(),
      startFollowUp: vi.fn<ConversationBinding["actions"]["startFollowUp"]>(),
      ...actions.conversation,
    },
  };
  const workspace: WorkspaceBinding = {
    state: {
      activeProjectId: state.activeProjectId,
      archivedThreadOrder: state.archivedThreadOrder,
      archivedThreads: state.archivedThreads,
      archivedThreadsFailure: state.archivedThreadsFailure,
      draftPlacement: state.draftPlacement,
      fileInvalidationsByRoot: state.fileInvalidationsByRoot,
      filePagesByRoot: state.filePagesByRoot,
      fileRefreshVersionsByRoot: state.fileRefreshVersionsByRoot,
      placements: state.placements,
      placementMovingThreadIds: state.placementMovingThreadIds,
      placementFailure: state.placementFailure,
      projectOrder: state.projectOrder,
      projects: state.projects,
      tasksByProject: state.tasksByProject,
      threadMetadata: state.threadMetadata,
      threadOrder: state.threadOrder,
    },
    actions: {
      archiveGroup: vi.fn<WorkspaceBinding["actions"]["archiveGroup"]>(),
      archiveProject: vi.fn<WorkspaceBinding["actions"]["archiveProject"]>(),
      archiveThread: vi.fn<WorkspaceBinding["actions"]["archiveThread"]>(),
      createEmptyProject: vi.fn(async () => ({ root: "/tmp/project" })),
      createGroup: vi.fn<WorkspaceBinding["actions"]["createGroup"]>(),
      createProject: vi.fn<WorkspaceBinding["actions"]["createProject"]>(),
      createProjectForPlacement:
        vi.fn<WorkspaceBinding["actions"]["createProjectForPlacement"]>(),
      loadArchived: vi.fn<WorkspaceBinding["actions"]["loadArchived"]>(),
      loadFiles: vi.fn<WorkspaceBinding["actions"]["loadFiles"]>(),
      refreshFiles: vi.fn(async (target, directory) => ({
        rootKey: target.type === "project" ? `project:${target.projectId}` : `thread:${target.threadId}`,
        directory, entries: [], newEntries: [], nextOffset: null, revision: "fixture",
      })),
      requestFileRefresh: vi.fn(),
      loadProjectFiles:
        vi.fn<WorkspaceBinding["actions"]["loadProjectFiles"]>(),
      moveThread: vi.fn<WorkspaceBinding["actions"]["moveThread"]>(),
      openProject: vi.fn<WorkspaceBinding["actions"]["openProject"]>(),
      openProjectForPlacement:
        vi.fn<WorkspaceBinding["actions"]["openProjectForPlacement"]>(),
      refreshProjectFileInvalidations:
        vi.fn<WorkspaceBinding["actions"]["refreshProjectFileInvalidations"]>(),
      refreshFileInvalidations:
        vi.fn<WorkspaceBinding["actions"]["refreshFileInvalidations"]>(),
      relinkProject: vi.fn<WorkspaceBinding["actions"]["relinkProject"]>(),
      removeProject: vi.fn<WorkspaceBinding["actions"]["removeProject"]>(),
      renameGroup: vi.fn<WorkspaceBinding["actions"]["renameGroup"]>(),
      renameProject: vi.fn<WorkspaceBinding["actions"]["renameProject"]>(),
      renameThread: vi.fn<WorkspaceBinding["actions"]["renameThread"]>(),
      rollbackLastTurn:
        vi.fn<WorkspaceBinding["actions"]["rollbackLastTurn"]>(),
      searchProjectFiles: vi.fn(async (_projectId, query) => ({
        query,
        matches: [],
      })),
      searchFiles: vi.fn(async (_target, query) => ({ query, matches: [] })),
      setPlacement: vi.fn<WorkspaceBinding["actions"]["setPlacement"]>(),
      setThreadPinned: vi.fn<WorkspaceBinding["actions"]["setThreadPinned"]>(),
      showProjectInFolder:
        vi.fn<WorkspaceBinding["actions"]["showProjectInFolder"]>(),
      unarchiveThread: vi.fn<WorkspaceBinding["actions"]["unarchiveThread"]>(),
      ...actions.workspace,
    },
  };
  const settings: SettingsBinding = {
    state: {
      catalogFailure: state.catalogFailure,
      catalogStatus: state.catalogStatus,
      credentialMutationByProvider: state.credentialMutationByProvider,
      credentials: state.credentials,
      dataHealth: state.dataHealth,
      providerCatalog: state.providerCatalog,
      refreshingDataHealth: state.refreshingDataHealth,
      refreshingRuntimeDiagnostics: state.refreshingRuntimeDiagnostics,
      runtimeDiagnostics: state.runtimeDiagnostics,
      runtimeDiagnosticsFailure: state.runtimeDiagnosticsFailure,
      savingSettings: state.savingSettings,
      settings: state.settings,
      settingsFailure: state.settingsFailure,
    },
    actions: {
      deleteCredential: vi.fn<SettingsBinding["actions"]["deleteCredential"]>(),
      refreshCatalog: vi.fn<SettingsBinding["actions"]["refreshCatalog"]>(),
      refreshDataHealth: vi.fn(async () => undefined),
      readLocalProfiles: vi.fn(async () => ({
        activeAccountId: "local",
        configuredAccountId: null,
        effectiveNextAccountId: "local",
        selectionMode: "auto" as const,
        restartRequired: false,
        profiles: [],
      })),
      selectLocalProfile: vi.fn(async (accountId: string | null) => ({
        activeAccountId: "local",
        configuredAccountId: accountId,
        effectiveNextAccountId: accountId ?? "local",
        selectionMode: accountId ? ("manual" as const) : ("auto" as const),
        restartRequired: Boolean(accountId && accountId !== "local"),
        profiles: [],
      })),
      refreshRuntimeDiagnostics: vi.fn(async () => undefined),
      revalidateCredential:
        vi.fn<SettingsBinding["actions"]["revalidateCredential"]>(),
      save: vi.fn<SettingsBinding["actions"]["save"]>(),
      setPermissionDefault:
        vi.fn<SettingsBinding["actions"]["setPermissionDefault"]>(),
      storeCredential: vi.fn<SettingsBinding["actions"]["storeCredential"]>(),
      ...actions.settings,
    },
  };
  const automations: AutomationsBinding = {
    state: {
      ...state.automation,
      authorityKey: `${state.serviceInstanceId ?? ""}\0${state.account.accountEpoch ?? 0}\0${state.account.accountId ?? state.account.user?.id ?? ""}`,
      defaultDraft: defaultAutomationDraft(state),
    },
    actions: {
      cancel: vi.fn<AutomationsBinding["actions"]["cancel"]>(),
      create: vi.fn<AutomationsBinding["actions"]["create"]>(),
      delete: vi.fn<AutomationsBinding["actions"]["delete"]>(),
      loadHistory: vi.fn<AutomationsBinding["actions"]["loadHistory"]>(),
      loadMore: vi.fn<AutomationsBinding["actions"]["loadMore"]>(),
      loadMoreRuns: vi.fn<AutomationsBinding["actions"]["loadMoreRuns"]>(),
      pause: vi.fn<AutomationsBinding["actions"]["pause"]>(),
      refresh: vi.fn<AutomationsBinding["actions"]["refresh"]>(),
      resume: vi.fn<AutomationsBinding["actions"]["resume"]>(),
      run: vi.fn<AutomationsBinding["actions"]["run"]>(),
      update: vi.fn<AutomationsBinding["actions"]["update"]>(),
      ...actions.automations,
    },
  };
  const activeThreadId = draftThread ? null : state.activeThreadId;
  const integrations: IntegrationsBinding = {
    state: {
      activeThreadId,
      authorityKey: `${state.serviceInstanceId ?? ""}:${state.account.accountEpoch ?? 0}:${state.account.access}:${state.account.accountId ?? state.account.user?.id ?? ""}`,
      catalog: state.integration.catalog,
      draftThread,
      failure: state.failure,
      mcp: state.integration.mcp,
      mutations: state.integration.mutations,
      pluginGrants: activeThreadId
        ? (state.integration.threadPluginGrants[activeThreadId] ?? null)
        : null,
      refreshing: state.integration.refreshing,
      skillDefaults: activeThreadId
        ? (state.integration.threadSkillDefaults[activeThreadId] ?? null)
        : null,
      threadRefreshing: Boolean(
        activeThreadId && state.integration.threadRefreshing[activeThreadId],
      ),
    },
    actions: {
      onInstallPlugin:
        vi.fn<IntegrationsBinding["actions"]["onInstallPlugin"]>(),
      onReloadMcpServers:
        vi.fn<IntegrationsBinding["actions"]["onReloadMcpServers"]>(),
      onRemoveMcpServer:
        vi.fn<IntegrationsBinding["actions"]["onRemoveMcpServer"]>(),
      onSetSkillEnabled:
        vi.fn<IntegrationsBinding["actions"]["onSetSkillEnabled"]>(),
      onStartMcpOauth:
        vi.fn<IntegrationsBinding["actions"]["onStartMcpOauth"]>(),
      onUninstallPlugin:
        vi.fn<IntegrationsBinding["actions"]["onUninstallPlugin"]>(),
      onUpdateThreadPluginGrants:
        vi.fn<IntegrationsBinding["actions"]["onUpdateThreadPluginGrants"]>(),
      onUpdateThreadSkillDefaults:
        vi.fn<IntegrationsBinding["actions"]["onUpdateThreadSkillDefaults"]>(),
      onUpsertMcpServer:
        vi.fn<IntegrationsBinding["actions"]["onUpsertMcpServer"]>(),
      ...actions.integrations,
    },
  };
  const pptPro: PptProBinding = {
    state: {
      available: Boolean(
        selectFeatureModel(state, "deepseek/deepseek-flash")
          ?? selectFeatureModel(state, "deepseek/deepseek-v4-pro"),
      ),
      authorityKey: "service-fixture:account-fixture",
      capability: { available: true },
      model: selectFeatureModel(state, state.threads[state.activeThreadId ?? ""]?.model ?? "deepseek/deepseek-flash"),
      models: selectPptProModels(state),
    },
    actions: {
      importTemplate: vi.fn<PptProBinding["actions"]["importTemplate"]>(),
      listTemplates: vi.fn(async () => []),
      loadTemplatePreview:
        vi.fn<PptProBinding["actions"]["loadTemplatePreview"]>(),
      recompileTemplate: vi.fn<PptProBinding["actions"]["recompileTemplate"]>(),
      renameTemplate: vi.fn<PptProBinding["actions"]["renameTemplate"]>(),
      removeTemplate: vi.fn<PptProBinding["actions"]["removeTemplate"]>(),
      startConversation: vi.fn<PptProBinding["actions"]["startConversation"]>(),
      ...actions.pptPro,
    },
  };
  const shell: ShellBinding = {
    state: {
      account: state.account,
      accountUsage: state.accountUsage,
      desktopUpdate: state.desktopUpdate,
      failure: state.failure,
      legacyHistoryNotice: state.legacyHistoryNotice,
      meetingTranscription: state.meetingTranscription,
      rootState: state.rootState,
    },
    actions: {
      abortMeetingTranscription:
        vi.fn<ShellBinding["actions"]["abortMeetingTranscription"]>(),
      cancelDesktopUpdateInstall:
        vi.fn<ShellBinding["actions"]["cancelDesktopUpdateInstall"]>(),
      checkDesktopUpdate:
        vi.fn<ShellBinding["actions"]["checkDesktopUpdate"]>(),
      downloadDesktopUpdate:
        vi.fn<ShellBinding["actions"]["downloadDesktopUpdate"]>(),
      dismissLegacyHistoryNotice:
        vi.fn<ShellBinding["actions"]["dismissLegacyHistoryNotice"]>(),
      dismissFailure: vi.fn<ShellBinding["actions"]["dismissFailure"]>(),
      inspectProjectRoot,
      logout: vi.fn<ShellBinding["actions"]["logout"]>(),
      openArtifactPath,
      openProjectFile,
      readDesktopUpdatePreferences: vi.fn(async () => ({
        automaticChecks: true,
        backgroundDownloads: true,
      })),
      requestDesktopUpdateInstall:
        vi.fn<ShellBinding["actions"]["requestDesktopUpdateInstall"]>(),
      retryDesktopUpdateRecovery:
        vi.fn<ShellBinding["actions"]["retryDesktopUpdateRecovery"]>(),
      saveDesktopUpdatePreferences: vi.fn(async (preferences) => preferences),
      refreshAccountUsage:
        vi.fn<ShellBinding["actions"]["refreshAccountUsage"]>(),
      refreshMeetingTranscription: vi.fn(),
      ...actions.shell,
    },
  };
  const transferStation: TransferStationBinding = {
    state: {
      ...state.transferStation,
    },
    actions: {
      add: vi.fn<TransferStationBinding["actions"]["add"]>(),
      clear: vi.fn<TransferStationBinding["actions"]["clear"]>(),
      remove: vi.fn<TransferStationBinding["actions"]["remove"]>(),
      resolve: vi.fn<TransferStationBinding["actions"]["resolve"]>(),
      retry: vi.fn<TransferStationBinding["actions"]["retry"]>(),
      dismissFailure: vi.fn(),
      ...actions.transferStation,
    },
  };
  return {
    automations,
    conversation,
    integrations,
    pptPro,
    settings,
    shell,
    transferStation,
    workspace,
  };
}
