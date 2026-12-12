import { CardConversationProvider } from "../card-conversation/CardConversationContext";
import { mergeComposerQuotes } from "../composer/composer-quotes";
import { mergeAttachmentsWithinLimit } from "../composer/composer-attachments";
import { SharedFilesInbox } from "../share-inbox/SharedFilesInbox";
import { latestThreadActivityAt } from "../common/thread-relative-time";
// Boundary: Workbench Renderer shell orchestration; never owns Runtime, Thread, or artifact authority.

import { PanelLeft, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";

import type { ServiceRecoveryState } from "../../platform/desktop-bootstrap";
import type { AppFailure } from "../../local-backend/app-failure";
import type {
  PlacementTarget,
  ThreadStartOrigin,
} from "../../local-backend/contracts";
import type {
  ConversationWorkspaceOptimisticSubmission as OptimisticSubmission,
} from "../conversation/ConversationWorkspace";
import type { ConversationBinding } from "../conversation/binding";
import {
  ConversationDraftRegistry,
  NEW_TASK_DRAFT_KEY,
  threadConversationDraftKey,
} from "../conversation/conversation-drafts";
import type { AutomationsBinding } from "../automations/binding";
import type { IntegrationsBinding } from "../integrations/binding";
import type { PptProBinding } from "../ppt-pro/binding";
import type { SettingsBinding } from "../settings/binding";
import { dataRecovery } from "../../platform/data-migration";
import type { WorkspaceBinding } from "../workspace/binding";
import { RelativeTimeClockProvider } from "../workspace/RelativeTimeClock";
import { ActionConfirmationProvider } from "../settings/action-confirmation-preference";
import { MeetingGlobalStatus } from "../meeting/MeetingGlobalStatus";
import { NavigationRail } from "./NavigationRail";
import {
  markThreadCompletionRead,
  latestCompletedAt,
  readThreadReadState,
  storeThreadReadState,
  unreadCompletedThreadIds,
} from "../workspace/thread-read-state";
import type {
  SelectedChannelFeatureBinding,
  SelectedChannelFeatureProps,
} from "../selected-channel/SelectedChannelFeature";
import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import type {
  ResearchRepositoryFeatureBinding,
  ResearchRepositoryFeatureProps,
} from "../research-repository/ResearchRepositoryFeature";
import type {
  MeetingFeatureBinding,
  MeetingFeatureProps,
} from "../meeting/MeetingFeature";
import type { ProductFeatureLoader } from "./ProductFeatureBoundary";
import type { ShellBinding } from "./binding";
import {
  meetingControlsActive,
  quarantinedDataNotice,
  unavailableDataLocations,
} from "./workbench-shell-helpers";
import { useWorkbenchViewNavigation } from "./controllers/useWorkbenchViewNavigation";
import { useNavigationRailLayout } from "./controllers/useNavigationRailLayout";
import { useDesktopUpdateCoordinator } from "./controllers/useDesktopUpdateCoordinator";
import { MainConversationPane } from "./MainConversationPane";
import { WorkbenchViewHost } from "./WorkbenchViewHost";
import {
  type TransferStationBinding,
  useTransferStationComposerFeedback,
} from "../transfer-station";
import { LibraryProvider } from "../library/LibraryContext";
import { DocumentPreview } from "../preview/DocumentPreview";
import { openArtifactPath } from "../../platform/artifact-open";
import { LibraryView } from "../library/LibraryView";
import "./WorkbenchShell.css";
import { recordFailureHandler } from "../../platform/error-diagnostics";
import type { TodoCommands } from "../todos/TodoPage";
import { recordProductTelemetry } from "../../platform/product-telemetry";
import { UserGuide } from "../user-guide/UserGuide";

export function WorkbenchShell({
  onRecover,
  recovery,
  automations,
  conversation,
  draftThread = false,
  integrations,
  loadMeetingFeature,
  loadResearchRepositoryFeature,
  loadSelectedChannelFeature,
  meeting,
  pptPro,
  researchRepository,
  selectedChannel,
  selectedChannelConversation,
  settings,
  shell,
  transferStation,
  todos,
  workspace,
}: {
  onRecover?: () => Promise<void>;
  recovery?: ServiceRecoveryState;
  automations: AutomationsBinding;
  conversation: ConversationBinding;
  draftThread?: boolean;
  integrations: IntegrationsBinding;
  loadMeetingFeature?: ProductFeatureLoader<MeetingFeatureProps>;
  loadResearchRepositoryFeature?: ProductFeatureLoader<ResearchRepositoryFeatureProps>;
  loadSelectedChannelFeature?: ProductFeatureLoader<SelectedChannelFeatureProps>;
  meeting?: MeetingFeatureBinding;
  pptPro: PptProBinding;
  researchRepository?: ResearchRepositoryFeatureBinding;
  selectedChannel?: SelectedChannelFeatureBinding;
  selectedChannelConversation?: SelectedChannelConversationBinding;
  settings: SettingsBinding;
  shell: ShellBinding;
  transferStation: TransferStationBinding;
  todos?: TodoCommands;
  workspace: WorkspaceBinding;
}) {
  const conversationState = conversation.state;
  const workspaceState = workspace.state;
  const shellState = shell.state;
  const accountId = shellState.account.accountId;
  const [selectedChannelNavigation, setSelectedChannelNavigation] = useState<{ tab: NonNullable<SelectedChannelFeatureProps["initialTab"]>; revision: number }>({ tab: "home", revision: 0 });
  const [conversationActivity, setConversationActivity] = useState(false);
  const [todoCount, setTodoCount] = useState(0);
  const [conversationWorkspaceRevision, setConversationWorkspaceRevision] = useState(0);
  const draftRegistryRef = useRef<ConversationDraftRegistry | null>(null);
  if (!draftRegistryRef.current) {
    draftRegistryRef.current = new ConversationDraftRegistry();
  }
  const draftRegistry = draftRegistryRef.current;
  const [launcherOptimistic, setLauncherOptimistic] =
    useState<OptimisticSubmission | null>(null);
  const [threadReadState, setThreadReadState] = useState(
    () => readThreadReadState(conversationState.threads, accountId),
  );
  const transferStationComposerFeedback = useTransferStationComposerFeedback(
    transferStation.state.items.map((item) => item.id),
  );
  const {
    activeView,
    canBack: navCanBack,
    canForward: navCanForward,
    closeProduct,
    goBack,
    goForward,
    openProduct,
    openView,
    visitedProducts,
  } = useWorkbenchViewNavigation({
    initialView: "conversation",
    activeThreadId: conversationState.activeThreadId,
    onSelectThread: conversation.actions.selectThread,
  });
  useEffect(() => {
    void settings.actions.refreshCatalog()
      .catch(recordFailureHandler("settings.provider-catalog.startup-refresh"));
  }, [accountId]);
  const deepseekCredential = settings.state.credentials.find(
    (entry) => entry.providerId === "deepseek",
  );
  const deepseekApiKeyMissing =
    settings.state.catalogStatus === "ready"
    && (deepseekCredential?.status === "missing"
      || (!deepseekCredential
        && settings.state.providerCatalog?.modelProviders.some(
          (provider) => provider.id === "deepseek" && provider.credentialStatus === "missing",
        )));
  useEffect(() => {
    if (!todos) return;
    let current = true;
    setTodoCount(0);
    void todos.readTodos()
      .then((resource) => {
        if (current) setTodoCount(resource.items.filter((item) => !item.completed).length);
      })
      .catch(recordFailureHandler("todos.count.read"));
    return () => { current = false; };
  }, [accountId, todos]);
  // Local data that could not be opened was moved aside so the desktop could still start. The
  // customer has to learn where that data went as soon as the workspace opens, because a startup
  // that only just recovered is exactly when they go looking for missing meetings or settings.
  useEffect(() => {
    void settings.actions.refreshDataHealth()
      .catch(recordFailureHandler("settings.data-health.startup-refresh"));
  }, [accountId]);
  const quarantineNotice = quarantinedDataNotice(settings.state.dataHealth);
  const [dismissedQuarantineNoticeId, setDismissedQuarantineNoticeId] = useState(
    () => localStorage.getItem("catalyst.data-recovery-notice.dismissed.v1"),
  );
  const unavailableData = unavailableDataLocations(settings.state.dataHealth);
  const [recoveringDataDomain, setRecoveringDataDomain] = useState<string | null>(null);
  const [projectCreatedPath, setProjectCreatedPath] = useState<string | null>(null);
  const [projectRootStatus, setProjectRootStatus] = useState<
    Record<string, "checking" | "available" | "unavailable">
  >({});
  const [projectRootFailures, setProjectRootFailures] = useState<Record<string, AppFailure>>({});
  const {
    collapsed: railCollapsed,
    collapse: collapseRail,
    expand: expandRail,
    overlayOpen: railOverlayOpen,
    resizing: railResizing,
    setOverlayOpen: setRailOverlayOpen,
    startResize: startRailResize,
    width: railWidth,
  } = useNavigationRailLayout();
  const {
    deferred: installDeferred,
    frozen: desktopUpdateFrozen,
    install: installPreparedUpdate,
  } = useDesktopUpdateCoordinator({
    update: shellState.desktopUpdate,
    requestInstall: shell.actions.requestDesktopUpdateInstall,
  });
  const updateInstallFrozen = desktopUpdateFrozen || recovery?.phase === "recovering" || recovery?.phase === "failed";
  const thread = !draftThread && conversationState.activeThreadId
    ? conversationState.threads[conversationState.activeThreadId]
    : undefined;
  const conversationDraftKey = draftThread || !conversationState.activeThreadId
    ? NEW_TASK_DRAFT_KEY
    : threadConversationDraftKey(conversationState.activeThreadId);
  const liveThreadIds = useMemo(
    () => new Set(Object.keys(conversationState.threads)),
    [conversationState.threads],
  );
  const liveThreadIdsRef = useRef<ReadonlySet<string>>(liveThreadIds);
  const currentDraftKeyRef = useRef(conversationDraftKey);
  const conversationDraftSession = useMemo(
    () => draftRegistry.openSession(conversationDraftKey),
    [conversationDraftKey, conversationWorkspaceRevision, draftRegistry],
  );
  const initialConversationDraft = conversationDraftSession.initialDraft;
  useLayoutEffect(() => {
    draftRegistry.pruneThreads(liveThreadIds);
    liveThreadIdsRef.current = liveThreadIds;
    currentDraftKeyRef.current = conversationDraftKey;
    conversationDraftSession.activate();
  }, [conversationDraftKey, conversationDraftSession, draftRegistry, liveThreadIds]);
  const activeThreadCompletedAt = thread ? latestCompletedAt(thread) : null;
  useEffect(() => {
    setThreadReadState(readThreadReadState(conversationState.threads, accountId));
  }, [accountId]);
  useEffect(() => {
    if (activeView !== "conversation" || !thread || activeThreadCompletedAt === null) return;
    setThreadReadState((current) => {
      const next = markThreadCompletionRead(current, thread);
      if (next !== current) storeThreadReadState(next, accountId);
      return next;
    });
  }, [accountId, activeThreadCompletedAt, activeView, thread?.id]);
  const projectRootKey = workspaceState.projectOrder
    .map((projectId) => `${projectId}:${workspaceState.projects[projectId]?.root ?? ""}`)
    .join("\u0000");
  useEffect(() => {
    let active = true;
    const entries = workspaceState.projectOrder.flatMap((projectId) => {
      const project = workspaceState.projects[projectId];
      return project ? [[projectId, project.root] as const] : [];
    });
    setProjectRootStatus(Object.fromEntries(entries.map(([projectId]) => [projectId, "checking"])));
    setProjectRootFailures({});
    void Promise.all(entries.map(async ([projectId, root]) => {
      const result = await shell.actions.inspectProjectRoot(root);
      return [projectId, result] as const;
    })).then((inspections) => {
      if (!active) return;
      setProjectRootStatus(Object.fromEntries(
        inspections.map(([projectId, result]) => [projectId, result.status]),
      ));
      setProjectRootFailures(Object.fromEntries(
        inspections.flatMap(([projectId, result]) => (
          result.status === "unavailable" ? [[projectId, result.failure] as const] : []
        )),
      ));
    });
    return () => { active = false; };
  }, [projectRootKey]);
  const unreadThreadIds = useMemo(
    () => unreadCompletedThreadIds(conversationState.threads, threadReadState),
    [conversationState.threads, threadReadState],
  );
  const protectedThreadIds = useMemo(() => {
    const ids = new Set<string>();
    if (shellState.rootState === "degraded") {
      for (const threadId of workspaceState.threadOrder) ids.add(threadId);
      for (const threadId of workspaceState.archivedThreadOrder) ids.add(threadId);
      return ids;
    }
    for (const [sourceThreadId, status] of Object.entries(
      conversationState.historyRerunBySource,
    )) {
      if (status.failure) continue;
      ids.add(sourceThreadId);
      if (status.forkThreadId) ids.add(status.forkThreadId);
    }
    return ids;
  }, [
    conversationState.historyRerunBySource,
    shellState.rootState,
    workspaceState.archivedThreadOrder,
    workspaceState.threadOrder,
  ]);
  const beginNewThread = useCallback((
    origin: ThreadStartOrigin = { type: "standard" },
    placement?: PlacementTarget,
  ) => {
    if (updateInstallFrozen) return;
    flushSync(() => {
      setLauncherOptimistic(null);
      if (thread || conversationActivity) {
        setConversationWorkspaceRevision((revision) => revision + 1);
      }
      openView("conversation");
      conversation.actions.newThread(origin, placement);
    });
  }, [conversation.actions, conversationActivity, openView, thread, updateInstallFrozen]);
  const selectThread = useCallback((threadId: string) => {
    flushSync(() => {
      setLauncherOptimistic(null);
      if (draftThread || conversationState.activeThreadId !== threadId) {
        setConversationWorkspaceRevision((revision) => revision + 1);
      }
      openView("conversation");
      conversation.actions.selectThread(threadId);
    });
    setThreadReadState((current) => {
      const next = markThreadCompletionRead(current, conversationState.threads[threadId]);
      storeThreadReadState(next, accountId);
      return next;
    });
  }, [accountId, conversation.actions, conversationState.activeThreadId,
    conversationState.threads, draftThread, openView]);
  const orderedThreadIds = useMemo(() => [
    ...workspaceState.threadOrder.filter(
      (threadId) => workspaceState.threadMetadata[threadId]?.pinned === true,
    ),
    ...workspaceState.threadOrder.filter(
      (threadId) => workspaceState.threadMetadata[threadId]?.pinned !== true,
    ),
  ], [workspaceState.threadMetadata, workspaceState.threadOrder]);
  const navigationRail = (
    <NavigationRail
      account={shellState.account}
      accountUsage={shellState.accountUsage}
      activeThreadId={draftThread ? null : conversationState.activeThreadId}
      archivedActive={activeView === "archived"}
      desktopUpdate={shellState.desktopUpdate}
      desktopUpdateInstallDeferred={installDeferred}
      onArchiveGroup={workspace.actions.archiveGroup}
      onArchiveProject={workspace.actions.archiveProject}
      onArchiveThread={workspace.actions.archiveThread}
      onCreateGroup={workspace.actions.createGroup}
      onCreateEmptyProject={async (name) => {
        const created = await workspace.actions.createEmptyProject(name);
        setProjectCreatedPath(created.root);
        window.setTimeout(() => setProjectCreatedPath((current) =>
          current === created.root ? null : current), 5_000);
      }}
      onDeleteThread={conversation.actions.deleteThread}
      onCheckDesktopUpdate={shell.actions.checkDesktopUpdate}
      onPrepareDesktopUpdateInstall={() => void installPreparedUpdate()}
      onRefreshAccountUsage={shell.actions.refreshAccountUsage}
      onRetryDesktopUpdateRecovery={() => {
        void shell.actions.retryDesktopUpdateRecovery()
          .catch(recordFailureHandler("desktop-update.recovery.retry"));
      }}
      onForkThread={conversation.actions.forkThread}
      onLogout={shell.actions.logout}
      onMoveThread={workspace.actions.moveThread}
      onNewThread={beginNewThread}
      integrationsActive={activeView === "integrations"}
      onOpenIntegrations={() => openView("integrations")}
      onOpenArchived={() => {
        openView("archived");
        void workspace.actions.loadArchived();
      }}
      onOpenProject={workspace.actions.openProject}
      onRemoveProject={workspace.actions.removeProject}
      onRenameProject={workspace.actions.renameProject}
      onRelinkProject={workspace.actions.relinkProject}
      onShowProjectInFolder={workspace.actions.showProjectInFolder}
      onOpenQuickStart={() => openView("quickstart")}
      onOpenPptPro={() => openView("pptPro")}
      onOpenLibrary={() => openView("library")}
      libraryActive={activeView === "library"}
      onOpenTodos={() => openView("todos")}
      onOpenMeetingMinutes={meeting && loadMeetingFeature
        ? () => openProduct("meeting")
        : undefined}
      onOpenResearchRepository={() => {
        researchRepository?.brokerReports.actions.closeReader();
        openProduct("researchRepository");
      }}
      onOpenSelectedChannel={() => {
        setSelectedChannelNavigation(current => ({ tab: "home", revision: current.revision + 1 }));
        openProduct("selectedChannel");
      }}
      selectedChannelActive={activeView === "selectedChannel" || activeView === "library"}
      apiKeyMissing={Boolean(deepseekApiKeyMissing)}
      onOpenProviderCredentials={() => {
        openView("providerCredentials");
        void settings.actions.refreshCatalog().catch(recordFailureHandler("settings.provider-catalog.open"));
      }}
      onOpenSettings={() => {
        openView("settings");
        void settings.actions.refreshRuntimeDiagnostics().catch(recordFailureHandler("settings.runtime-diagnostics.refresh"));
        void settings.actions.refreshDataHealth().catch(recordFailureHandler("settings.data-health.refresh"));
      }}
      todoCount={todoCount}
      todosActive={activeView === "todos"}
      onRenameGroup={workspace.actions.renameGroup}
      onRenameThread={workspace.actions.renameThread}
      onResizePointerDown={startRailResize}
      onRollbackLastTurn={workspace.actions.rollbackLastTurn}
      onSelectThread={selectThread}
      onBack={goBack}
      onForward={goForward}
      canBack={navCanBack}
      canForward={navCanForward}
      onSetThreadPinned={workspace.actions.setThreadPinned}
      onToggleCollapsed={collapseRail}
      onUnarchiveThread={workspace.actions.unarchiveThread}
      placements={workspaceState.placements}
      projectOrder={workspaceState.projectOrder}
      projects={workspaceState.projects}
      projectRootFailures={projectRootFailures}
      projectRootStatus={projectRootStatus}
      protectedThreadIds={protectedThreadIds}
      readOnly={shellState.rootState === "degraded"}
      tasksByProject={workspaceState.tasksByProject}
      unreadThreadIds={unreadThreadIds}
      threadMetadata={workspaceState.threadMetadata}
      threadOrder={orderedThreadIds}
      threads={conversationState.threads}
      width={railWidth}
    />
  );
  const railExpandControl = railCollapsed ? (
    <button
      aria-label="展开侧栏"
      className="window-titlebar-button"
      onClick={expandRail}
      type="button"
    >
      <PanelLeft aria-hidden="true" size={17} />
    </button>
  ) : null;
  const meetingGlobalStatus = meeting
    && loadMeetingFeature
    && meetingControlsActive(shellState.meetingTranscription) ? (
      <MeetingGlobalStatus
        onOpen={() => openProduct("meeting")}
        resource={shellState.meetingTranscription}
      />
    ) : null;
  return (
    <UserGuide accountId={accountId}
      welcome={shellState.rootState === "ready" && !updateInstallFrozen
        && workspaceState.threadOrder.length === 0 && workspaceState.projectOrder.length === 0
        && !conversationState.activeThreadId && transferStation.state.items.length === 0}
      disabled={updateInstallFrozen || shellState.rootState !== "ready"}
      destinations={{
        conversation: () => beginNewThread(),
        quickstart: () => openView("quickstart"),
        integrations: () => openView("integrations"),
        library: !selectedChannel || selectedChannelConversation && loadSelectedChannelFeature ? () => openView("library") : undefined,
        pptPro: () => openView("pptPro"),
        todos: todos ? () => openView("todos") : undefined,
        settings: () => openView("settings"),
        meeting: meeting && loadMeetingFeature ? () => openProduct("meeting") : undefined,
        researchRepository: researchRepository && loadResearchRepositoryFeature ? () => {
          researchRepository.brokerReports.actions.closeReader();
          openProduct("researchRepository");
        } : undefined,
        ...Object.fromEntries((["wechat", "rss", "market", "followedCompanies"] as const).map(tab => [tab,
          selectedChannel && selectedChannelConversation && loadSelectedChannelFeature ? () => {
            setSelectedChannelNavigation(current => ({ tab, revision: current.revision + 1 }));
            openProduct("selectedChannel");
          } : undefined,
        ])),
      }}>
      {(welcomeCard) => (
    <ActionConfirmationProvider>
      <RelativeTimeClockProvider>
      <CardConversationProvider key={transferStation.authorityKey}
        disabled={updateInstallFrozen || shellState.rootState === "degraded"}
        threads={workspaceState.threadOrder.filter(id => !protectedThreadIds.has(id)).flatMap(id => conversationState.threads[id] ? [conversationState.threads[id]] : [])}
        onTelemetry={(event) => {
          recordProductTelemetry({
            eventId: event.eventId,
            module: "card_conversation",
            action: event.action,
            success: event.success,
            durationMs: event.durationMs,
            errorCode: event.errorCode,
          });
        }}
        onSend={(content, threadId) => {
          if (updateInstallFrozen || shellState.rootState === "degraded") throw new Error("当前暂时无法加入对话，请稍后重试。");
          if (threadId !== null && (!workspaceState.threadOrder.includes(threadId) || protectedThreadIds.has(threadId))) throw new Error("该对话暂不可用，请重新选择。");
          const key = threadId === null ? NEW_TASK_DRAFT_KEY : threadConversationDraftKey(threadId);
          const existing = draftRegistry.read(key);
          const quotes = mergeComposerQuotes(existing?.quotes ?? [], [content.text]);
          if (!quotes.includes(content.text.trim())) throw new Error("每次最多加入 8 段引用，请先移除一段后重试。");
          draftRegistry.delete(key);
          draftRegistry.write(key, {
            attachments: existing?.attachments ?? [],
            prompt: existing?.prompt ?? "",
            quotes,
            reasoningEffort: existing?.reasoningEffort ?? "medium",
            skills: existing?.skills ?? [],
          });
          flushSync(() => {
            setLauncherOptimistic(null);
            setConversationWorkspaceRevision(revision => revision + 1);
            if (threadId === null) conversation.actions.newThread({ type: "standard" });
            else conversation.actions.selectThread(threadId);
            openView("conversation");
          });
        }}>
      <LibraryProvider key={transferStation.authorityKey} binding={transferStation} readFeed={selectedChannel?.home.actions.readFeed} feedbackFeed={selectedChannel?.home.actions.feedbackFeed} renderFilePreview={(path, name) => <DocumentPreview target={{ path, name }} onOpenWithDefault={(target) => openArtifactPath(target.path)} />} onOpenLibrary={() => openView("library")}>
      <div
        aria-label="Cata"
        className={`catalyst-app${railCollapsed ? " is-rail-collapsed" : ""}${railOverlayOpen ? " is-rail-overlay" : ""}`}
        role="application"
        style={{ "--cw-rail-width": `${railWidth}px` } as CSSProperties}
      >
      <SharedFilesInbox
        key={conversationState.sourceAuthorityKey ?? accountId}
        enabled={!updateInstallFrozen && shellState.rootState === "ready"}
        currentThreadId={draftThread ? null : conversationState.activeThreadId}
        threads={workspaceState.threadOrder.filter((id) => !protectedThreadIds.has(id))
          .flatMap((id) => conversationState.threads[id] ? [conversationState.threads[id]] : [])
          .sort((a, b) => (latestThreadActivityAt(b) ?? 0) - (latestThreadActivityAt(a) ?? 0))
          .map((item) => {
            const placement = workspaceState.placements[item.id]?.target;
            return {
              id: item.id,
              title: item.name?.trim() || item.preview || "未命名对话",
              project: placement && placement.type !== "temporary" ? workspaceState.projects[placement.projectId]?.name : undefined,
            };
          })}
        onImport={(attachments, threadId) => {
          if (updateInstallFrozen || shellState.rootState !== "ready") throw new Error("Cata 暂时无法添加文件，请稍后重试。");
          if (threadId !== null && (!workspaceState.threadOrder.includes(threadId) || !conversationState.threads[threadId] || protectedThreadIds.has(threadId))) throw new Error("该对话暂不可用，请重新选择。");
          const key = threadId === null ? NEW_TASK_DRAFT_KEY : threadConversationDraftKey(threadId);
          const existing = draftRegistry.read(key);
          const merged = mergeAttachmentsWithinLimit(existing?.attachments ?? [], attachments, 32);
          if (merged.rejected) throw new Error("对话草稿最多支持 32 个附件，请先移除部分附件。");
          draftRegistry.delete(key);
          draftRegistry.write(key, {
            attachments: merged.attachments,
            prompt: existing?.prompt ?? "",
            quotes: existing?.quotes ?? [],
            reasoningEffort: existing?.reasoningEffort ?? "medium",
            skills: existing?.skills ?? [],
          });
          flushSync(() => {
            setLauncherOptimistic(null);
            setConversationWorkspaceRevision((revision) => revision + 1);
            if (threadId === null) conversation.actions.newThread({ type: "standard" });
            else conversation.actions.selectThread(threadId);
            openView("conversation");
          });
        }}
      />
      {!railCollapsed ? navigationRail : (
        <div
          aria-label="显示侧栏"
          className={`navigation-rail-edge${railOverlayOpen ? " is-open" : ""}`}
          onPointerEnter={() => setRailOverlayOpen(true)}
          onPointerLeave={() => {
            if (!railResizing) setRailOverlayOpen(false);
          }}
        >
          {railOverlayOpen ? navigationRail : null}
        </div>
      )}
      <main className="workbench-main">
        {welcomeCard}
        {deepseekApiKeyMissing && activeView !== "providerCredentials" ? (
          <div className="runtime-banner" role="status">
            <span>
              <strong>尚未配置 DeepSeek API Key</strong>
              {" · 填入你的 DeepSeek API Key 即可使用对话、联网搜索与内置技能（密钥仅保存在本机）。"}
            </span>
            <button
              onClick={() => {
                openView("providerCredentials");
                void settings.actions.refreshCatalog().catch(recordFailureHandler("settings.provider-catalog.banner"));
              }}
              type="button"
            >
              配置 DeepSeek API Key
            </button>
          </div>
        ) : null}
        {onRecover && (shellState.rootState === "degraded" || recovery?.phase !== "idle" && recovery !== undefined) ? (
          <div className="runtime-banner" role="status">
            <span>
              <strong>{recovery?.phase === "recovering" ? "正在恢复本地服务" : recovery?.phase === "recovered" ? "服务已恢复" : recovery?.phase === "failed" ? "本地服务恢复失败" : "执行服务暂时不可用"}</strong>
              {recovery?.phase === "recovered"
                ? " · 请核验上次任务结果；服务恢复不会重新执行原任务。"
                : " · 恢复会重启本地服务，并中断其他正在运行的后台任务。草稿会保留，原任务结果仍需核验。"}
              {recovery?.message ? ` ${recovery.message}` : ""}
              {recovery?.phase === "failed" ? " 如持续失败，请重启应用。" : ""}
            </span>
            {recovery?.phase !== "recovered" || shellState.rootState === "degraded" ? (
              <button disabled={recovery?.phase === "recovering" || desktopUpdateFrozen} onClick={() => void onRecover()} type="button">
                {recovery?.phase === "recovering" ? "正在恢复…" : "恢复本地服务"}
              </button>
            ) : null}
          </div>
        ) : null}
        {unavailableData.map((entry) => (
          <div className="quarantined-data-banner" key={entry.domain} role="alert">
            <span>{entry.label}数据无法读取，其他模块仍可正常使用。</span>
            <button
              className="data-recovery-action"
              disabled={recoveringDataDomain !== null}
              onClick={() => {
                setRecoveringDataDomain(entry.domain);
                void dataRecovery.recover(entry.domain)
                  .then((result) => {
                    if (result.status === "failed") throw new Error(result.message);
                  })
                  .catch(recordFailureHandler(`data-recovery.${entry.domain}`))
                  .finally(() => setRecoveringDataDomain(null));
              }}
              type="button"
            >
              {recoveringDataDomain === entry.domain ? "处理中…" : "查看并恢复"}
            </button>
          </div>
        ))}
        {quarantineNotice && quarantineNotice.id !== dismissedQuarantineNoticeId ? (
          <div className="quarantined-data-banner" role="alert">
            <span>
              {quarantineNotice.labels.join("、")}的旧内容无法读取。Cata 已保留旧内容并用空白数据恢复运行。
            </span>
            <button
              className="data-recovery-action"
              onClick={() => {
                openView("settings");
                void settings.actions.refreshDataHealth()
                  .catch(recordFailureHandler("settings.data-health.recovery-notice"));
              }}
              type="button"
            >
              查看详情
            </button>
            <button
              aria-label="关闭数据隔离提示"
              onClick={() => {
                localStorage.setItem(
                  "catalyst.data-recovery-notice.dismissed.v1",
                  quarantineNotice.id,
                );
                setDismissedQuarantineNoticeId(quarantineNotice.id);
              }}
              type="button"
            >
              <X aria-hidden="true" size={15} />
            </button>
          </div>
        ) : null}
        {shellState.legacyHistoryNotice ? (
          <div className="legacy-history-banner" role="status">
            <span>历史记录已恢复</span>
            <button
              aria-label="关闭历史恢复提示"
              onClick={shell.actions.dismissLegacyHistoryNotice}
              type="button"
            >
              <X aria-hidden="true" size={15} />
            </button>
          </div>
        ) : null}
        {projectCreatedPath ? (
          <div className="project-created-banner" role="status">
            <span>空项目已新建到下载文件夹：{projectCreatedPath}</span>
            <button aria-label="关闭项目创建提示" onClick={() => setProjectCreatedPath(null)} type="button">×</button>
          </div>
        ) : null}
        <MainConversationPane
          active={activeView === "conversation"}
          conversation={conversation}
          composerKey={conversationDraftKey}
          recoveryRevision={recovery?.revision ?? 0}
          draftThread={draftThread}
          initialDraft={initialConversationDraft}
          installFrozen={updateInstallFrozen}
          onActivityChange={setConversationActivity}
          onDraftChange={(draft) => {
            if (conversationDraftSession.key !== NEW_TASK_DRAFT_KEY
              && !liveThreadIdsRef.current.has(
                conversationDraftSession.key.slice("thread:".length),
              )) return false;
            return conversationDraftSession.write(draft);
          }}
          onDraftRecovery={(update) => {
            if (conversationDraftSession.key !== NEW_TASK_DRAFT_KEY
              && !liveThreadIdsRef.current.has(
                conversationDraftSession.key.slice("thread:".length),
              )) return undefined;
            const recovered = conversationDraftSession.recover(update);
            if (recovered && currentDraftKeyRef.current === conversationDraftSession.key) {
              setConversationWorkspaceRevision((revision) => revision + 1);
            }
            return recovered;
          }}
          onOpenMeeting={() => {
            if (meeting && loadMeetingFeature) openProduct("meeting");
          }}
          onOpenPptPro={() => openView("pptPro")}
          onOpenProviderSettings={() => openView("providerCredentials")}
          onOptimisticSubmissionClear={() => setLauncherOptimistic(null)}
          onResolveTransferStationItem={transferStation.actions.resolve}
          onTransferStationItemResult={transferStationComposerFeedback.report}
          openArtifactPath={shell.actions.openArtifactPath}
          optimisticSubmission={launcherOptimistic}
          pptProModel={pptPro.state.model}
          pptProModels={pptPro.state.models}
          settings={settings}
          shell={shell}
          titlebarLeading={railExpandControl}
          workspaceLeading={meetingGlobalStatus}
          workspace={workspace}
          workspaceRevision={conversationWorkspaceRevision}
        />
        {activeView === "library" && !selectedChannel ? <LibraryView titlebarLeading={railExpandControl} /> : null}
        <WorkbenchViewHost
          selectedChannelNavigation={selectedChannelNavigation}
          recoveryRevision={recovery?.revision ?? 0}
          activeView={activeView}
          automations={automations}
          conversation={conversation}
          draftThread={draftThread}
          installFrozen={updateInstallFrozen}
          integrations={integrations}
          loaders={{
            meeting: loadMeetingFeature,
            researchRepository: loadResearchRepositoryFeature,
            selectedChannel: loadSelectedChannelFeature,
          }}
          navigation={{
            closeProduct,
            openView,
            visitedProducts,
          }}
          onOptimisticSubmissionChange={setLauncherOptimistic}
          onSelectConversationThread={selectThread}
          onStartLibraryConversation={(prompt) => {
            if (updateInstallFrozen) return;
            // Preserve an existing unsent draft while adding the resource request.
            const existing = draftRegistry.read(NEW_TASK_DRAFT_KEY);
            draftRegistry.delete(NEW_TASK_DRAFT_KEY);
            draftRegistry.write(NEW_TASK_DRAFT_KEY, {
              attachments: existing?.attachments ?? [],
              quotes: existing?.quotes ?? [],
              reasoningEffort: existing?.reasoningEffort ?? "medium",
              skills: existing?.skills ?? [],
              prompt: existing?.prompt.trim() ? `${existing.prompt}\n\n${prompt}` : prompt,
            });
            flushSync(() => {
              setLauncherOptimistic(null);
              setConversationWorkspaceRevision((revision) => revision + 1);
              conversation.actions.newThread({ type: "standard" });
              openView("conversation");
            });
          }}
          products={{
            meeting,
            researchRepository,
            selectedChannel,
            selectedChannelConversation,
          }}
          pptPro={pptPro}
          settings={settings}
          shell={shell}
          todos={todos}
          onTodoCountChange={setTodoCount}
          titlebarLeading={railExpandControl}
          workspaceLeading={meetingGlobalStatus}
          workspace={workspace}
        />
        </main>

      </div>
      </LibraryProvider>
      </CardConversationProvider>
      </RelativeTimeClockProvider>
    </ActionConfirmationProvider>
      )}
    </UserGuide>
  );
}
