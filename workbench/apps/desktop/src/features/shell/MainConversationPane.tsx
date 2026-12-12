import { TaskDataSourcePicker } from "../data-sources/TaskDataSourcePicker";
import { accountAuthorityIdentity } from "../../local-backend/contracts";
import { defaultDataSources } from "../../local-backend/contracts/data-sources";
// Boundary: Workbench Renderer conversation-pane composition; projects bindings without Local Backend authority.

import { previewTargetFromPathLink } from "../preview/preview-format";
import { CircleAlert, Files, PanelRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { permissionModeFromSettings } from "../../local-backend/permission-modes";
import { CompactControl } from "../conversation/CompactControl";
import { ContextUsage } from "../conversation/ContextUsage";
import {
  type ConversationWorkspaceActions,
  type ConversationWorkspaceOptimisticSubmission,
  type ConversationWorkspaceProps,
} from "../conversation/ConversationWorkspace";
import type { ConversationBinding } from "../conversation/binding";
import type {
  ConversationDraftSnapshot,
  ConversationDraftUpdater,
} from "../conversation/conversation-drafts";
import { FollowUpQueueStore } from "../conversation/follow-up-queue-store";
import { NewTaskWelcome } from "../conversation/NewTaskWelcome";
import { parseConversationOrigin } from "../workspace/conversation-navigation";
import {
  ConversationFileWorkspace,
  countConversationWorkspaceFiles,
  useConversationFileWorkspace,
} from "../files/ConversationFileWorkspace";
import {
  fileNameFromPath,
  type FilePreviewTarget,
} from "../preview/preview-format";
import { useConversationPreviewTabs } from "../preview/useConversationPreviewTabs";
import { resolveLauncherSkill } from "../thread-launch/launcher-skill";
import { AuxiliaryContentPanel } from "../side-panel/AuxiliaryContentPanel";
import { useAuxiliaryPanel } from "../side-panel/useAuxiliaryPanel";
import type { SettingsBinding } from "../settings/binding";
import type { PptProBinding } from "../ppt-pro/binding";
import type { WorkspaceBinding } from "../workspace/binding";
import type { ShellBinding } from "./binding";
import type { TransferStationBinding } from "../transfer-station";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { localizedCommandFailure } from "./workbench-shell-helpers";
import { ConversationWorkspaceLayout } from "./ConversationWorkspaceLayout";
import { ConversationMainRegion } from "./ConversationMainRegion";

type HistoryRerunStatus =
  ConversationBinding["state"]["historyRerunBySource"][string];

export type MainConversationPaneProps = {
  active: boolean;
  conversation: ConversationBinding;
  composerKey?: string;
  recoveryRevision?: number;
  draftThread: boolean;
  initialDraft?: ConversationDraftSnapshot;
  installFrozen: boolean;
  onActivityChange(active: boolean): void;
  onDraftChange?: (draft: ConversationDraftSnapshot) => boolean | void;
  onDraftRecovery?: (
    update: ConversationDraftUpdater,
  ) => ConversationDraftSnapshot | undefined;
  onOpenMeeting(): void;
  onOpenPptPro(): void;
  onOpenProviderSettings(): void;
  onOptimisticSubmissionClear(): void;
  onResolveTransferStationItem: TransferStationBinding["actions"]["resolve"];
  onTransferStationItemResult?: (itemId: string, error: string | null) => void;
  openArtifactPath(path: string): Promise<unknown> | unknown;
  optimisticSubmission: ConversationWorkspaceOptimisticSubmission | null;
  pptProModel: PptProBinding["state"]["model"];
  pptProModels: PptProBinding["state"]["models"];
  settings: SettingsBinding;
  shell: ShellBinding;
  titlebarLeading?: ReactNode;
  workspaceLeading?: ReactNode;
  workspace: WorkspaceBinding;
  workspaceRevision: number;
};

export function MainConversationPane({
  active,
  conversation,
  composerKey,
  recoveryRevision = 0,
  draftThread,
  initialDraft,
  installFrozen,
  onActivityChange,
  onDraftChange,
  onDraftRecovery,
  onOpenMeeting,
  onOpenPptPro,
  onOpenProviderSettings,
  onOptimisticSubmissionClear,
  onResolveTransferStationItem,
  onTransferStationItemResult,
  openArtifactPath,
  optimisticSubmission,
  pptProModel,
  pptProModels,
  settings,
  shell,
  titlebarLeading,
  workspaceLeading,
  workspace,
  workspaceRevision,
}: MainConversationPaneProps) {
  const navigationContainerRef = useRef<HTMLDivElement>(null);
  // Owned here, above `key={workspaceRevision}`: queued follow-ups outlive task switches and new
  // task commits, which otherwise discarded every instruction still waiting for its running turn.
  const followUpQueueRef = useRef<FollowUpQueueStore | null>(null);
  if (!followUpQueueRef.current) followUpQueueRef.current = new FollowUpQueueStore();
  const followUpQueueStore = followUpQueueRef.current;
  const conversationState = conversation.state;
  const workspaceState = workspace.state;
  // Archiving or deleting a task retires its queued follow-ups: the customer chose to put the task
  // away, and keeping the drafts would leave them invisible and unable to dispatch. Discarding is
  // acceptable here precisely because it follows a deliberate action, but it must not be silent.
  const [discardedFollowUps, setDiscardedFollowUps] = useState(0);
  useEffect(() => {
    const discarded = followUpQueueStore.retireThreads(conversationState.retiredThreadIds);
    if (discarded > 0) setDiscardedFollowUps(discarded);
  }, [conversationState.retiredThreadIds, followUpQueueStore]);
  const shellState = shell.state;
  const [preferredCompactOverlay, setPreferredCompactOverlay] = useState<
    "auxiliary" | "explorer"
  >("explorer");
  const bringAuxiliaryOverlayForward = useCallback(
    () => setPreferredCompactOverlay("auxiliary"),
    [],
  );
  const panelSessionId = draftThread
    ? `draft:${workspaceRevision}`
    : conversationState.activeThreadId;
  const auxiliary = useAuxiliaryPanel({
    active,
    conversationId: panelSessionId,
    onBrowserAutoOpen: bringAuxiliaryOverlayForward,
  });
  const previewTabs = useConversationPreviewTabs(panelSessionId);
  const thread =
    !draftThread && conversationState.activeThreadId
      ? conversationState.threads[conversationState.activeThreadId]
      : undefined;
  const previewReloadKey = thread
    ? thread.turns.filter((turn) => turn.state !== "inProgress").length
    : 0;
  const activeProject = workspaceState.activeProjectId
    ? workspaceState.projects[workspaceState.activeProjectId]
    : undefined;
  const placementValue = useMemo(
    () =>
      (draftThread
        ? workspaceState.draftPlacement
        : conversationState.activeThreadId
          ? workspaceState.placements[conversationState.activeThreadId]?.target
          : undefined) ?? { type: "temporary" as const },
    [
      conversationState.activeThreadId,
      draftThread,
      workspaceState.draftPlacement,
      workspaceState.placements,
    ],
  );
  const draftProjectId =
    draftThread && placementValue.type !== "temporary"
      ? placementValue.projectId
      : null;
  const contextProject = draftProjectId
    ? workspaceState.projects[draftProjectId]
    : activeProject;
  const placement = conversationState.activeThreadId
    ? (workspaceState.placements[conversationState.activeThreadId] ?? null)
    : null;
  const fileWorkspace = useConversationFileWorkspace({
    authorityKey: accountAuthorityIdentity(shellState.account),
    conversationId: panelSessionId,
    defaultExplorerOpen: !draftThread,
    draftPlacement: draftThread ? workspaceState.draftPlacement : null,
    placement,
    projects: workspaceState.projects,
    thread: thread ?? null,
  });
  const openPreview = useCallback(
    (target: FilePreviewTarget) => {
      previewTabs.open(target);
      auxiliary.openMode("preview");
      setPreferredCompactOverlay("auxiliary");
    },
    [auxiliary.openMode, previewTabs.open],
  );
  const openFilePath = useCallback(
    (path: string) => {
      openPreview(previewTargetFromPathLink(path));
    },
    [openPreview],
  );
  const interactions = useMemo(
    () =>
      draftThread
        ? []
        : Object.values(conversationState.interactions).filter(
            (interaction) =>
              interaction.threadId === conversationState.activeThreadId,
          ),
    [
      conversationState.activeThreadId,
      conversationState.interactions,
      draftThread,
    ],
  );
  const runningTurn = thread?.turns.find((turn) => turn.state === "inProgress");
  const compacting = Boolean(
    thread && conversationState.compactingThreadIds[thread.id],
  );
  const pptProConversation =
    parseConversationOrigin(thread?.threadSource).type === "pptPro";
  const conversationModels = useMemo(
    () => (pptProConversation ? pptProModels : conversationState.models),
    [conversationState.models, pptProConversation, pptProModels],
  );
  const selectedConversationModelId = pptProConversation
    ? (pptProModel?.modelId ?? null)
    : (thread?.model ?? conversationState.selectedModelId);
  const welcomeContextCount = useMemo(() => {
    return countConversationWorkspaceFiles(fileWorkspace.roots, workspaceState);
  }, [fileWorkspace.roots, workspaceState]);
  const retainedHistoryFork = Object.entries(
    conversationState.historyRerunBySource,
  ).find(([, status]) => status.failure && status.forkThreadId)?.[1];
  const activeHistoryRerun = historyRerunForThread(
    conversationState.historyRerunBySource,
    conversationState.activeThreadId,
  );
  const historyRerunPending = Boolean(
    activeHistoryRerun && !activeHistoryRerun.status.failure,
  );
  const placementMoving = Boolean(
    thread && workspaceState.placementMovingThreadIds[thread.id],
  );
  const disabled =
    shellState.rootState !== "ready" ||
    installFrozen ||
    (!thread && !draftThread) ||
    historyRerunPending ||
    placementMoving ||
    !selectedConversationModelId;
  const [draftDataSources, setDraftDataSources] = useState(defaultDataSources);
  const [dataSourcesBusy, setDataSourcesBusy] = useState(false);
  useEffect(() => {
    setDraftDataSources(defaultDataSources());
    setDataSourcesBusy(false);
  }, [composerKey, conversationState.sourceAuthorityKey]);
  const conversationWorkspaceActions = useMemo<ConversationWorkspaceActions>(
    () => ({
      onDownloadArtifact: conversation.actions.downloadArtifact,
      onGuideFollowUp: conversation.actions.guideFollowUp,
      onHistoricalRerun: conversation.actions.historicalRerun,
      onInterrupt: conversation.actions.interrupt,
      onListArtifacts: conversation.actions.listArtifacts,
      onLoadOlderHistory: conversation.actions.loadOlderThreadHistory,
      onOpenFilePath: openFilePath,
      onPrewarm: conversation.actions.prewarm,
      onReasoningEffortChange: conversation.actions.selectReasoningEffort,
      onRespond: conversation.actions.respond,
      onSelectModel: pptProConversation
        ? undefined
        : conversation.actions.selectModel,
      onSend: (prompt, skills, attachments, reasoningEffort, permissionMode) =>
        conversation.actions.send({
          attachments,
          dataSources:
            !thread &&
            JSON.stringify(draftDataSources) !==
              JSON.stringify(defaultDataSources())
              ? draftDataSources
              : undefined,
          permissionMode,
          prompt,
          reasoningEffort,
          skills,
        }),
      onStartFollowUp: conversation.actions.startFollowUp,
      onResendDiscardedGuidance: conversation.actions.resendDiscardedGuidance,
      onDismissDiscardedGuidance: conversation.actions.dismissDiscardedGuidance,
    }),
    [
      draftDataSources,
      thread,
      conversation.actions.downloadArtifact,
      conversation.actions.guideFollowUp,
      conversation.actions.historicalRerun,
      conversation.actions.interrupt,
      conversation.actions.listArtifacts,
      conversation.actions.loadOlderThreadHistory,
      conversation.actions.prewarm,
      conversation.actions.selectReasoningEffort,
      conversation.actions.respond,
      conversation.actions.selectModel,
      conversation.actions.send,
      conversation.actions.startFollowUp,
      conversation.actions.resendDiscardedGuidance,
      conversation.actions.dismissDiscardedGuidance,
      openFilePath,
      pptProConversation,
    ],
  );

  const projects = useMemo(
    () =>
      workspaceState.projectOrder.flatMap(
        (id) => workspaceState.projects[id] ?? [],
      ),
    [workspaceState.projectOrder, workspaceState.projects],
  );
  const renderWelcome = useCallback(
    (
      injectDraft: Parameters<
        NonNullable<ConversationWorkspaceProps["renderWelcome"]>
      >[0],
    ) => (
      <NewTaskWelcome
        contextCount={welcomeContextCount}
        onMeeting={onOpenMeeting}
        onStarter={(starter) => {
          if (starter.id === "slides") {
            onOpenPptPro();
            return;
          }
          const skill = starter.skillId
            ? resolveLauncherSkill(
                starter.skillId,
                conversationState.capabilities,
              )
            : undefined;
          injectDraft({
            attachments: [],
            prompt: starter.prompt,
            skills: skill ? [skill] : [],
          });
        }}
        projectName={contextProject?.name ?? null}
      />
    ),
    [
      contextProject?.name,
      conversationState.capabilities,
      onOpenMeeting,
      onOpenPptPro,
      welcomeContextCount,
    ],
  );
  const statusBanners = useMemo(
    () => (
      <>
        {discardedFollowUps > 0 ? (
          <div className="runtime-banner" role="status">
            <CircleAlert aria-hidden="true" size={17} />
            <span>
              <strong>已丢弃 {discardedFollowUps} 条未发送的后续消息</strong> ·
              这些消息属于刚归档或删除的任务，没有发送给 Agent。
            </span>
            <button onClick={() => setDiscardedFollowUps(0)} type="button">
              知道了
            </button>
          </div>
        ) : null}
        {placementMoving ? (
          <div className="runtime-banner" role="status">
            <span>正在切换主工作区</span>
          </div>
        ) : null}
        {shellState.rootState === "degraded" ? (
          <div className="runtime-banner" role="status">
            <CircleAlert aria-hidden="true" size={17} />
            {shellState.account.authoritySource === "lastKnownGood" ? (
              <span>
                <strong>账号服务暂时不可用</strong> ·
                当前仅可查看此账号的本地历史，恢复连接后需重启以继续操作。
              </span>
            ) : (
              <span>
                <strong>Cata 本地服务暂时不可用</strong> ·
                请使用“恢复本地服务”；上次任务结果仍需核验。
              </span>
            )}
          </div>
        ) : null}
        {shellState.failure ? (
          <ErrorNotice
            compact
            context="操作未完成"
            failure={localizedCommandFailure(shellState.failure)}
            onDismiss={() => {
              if (shellState.failure) shell.actions.dismissFailure(shellState.failure);
            }}
          />
        ) : null}
      </>
    ),
    [
      discardedFollowUps,
      placementMoving,
      shellState.account.authoritySource,
      shellState.failure,
      shellState.rootState,
      shell.actions,
    ],
  );
  const conversationWorkspaceProps = useMemo<ConversationWorkspaceProps>(
    () => ({
      actions: conversationWorkspaceActions,
      active,
      capabilities: conversationState.capabilities,
      composerKey,
      recoveryRevision,
      contextUsage: thread
        ? conversationState.contextUsageByThread[thread.id]
        : undefined,
      disabled: disabled || dataSourcesBusy,
      deliveryTemplates:
        !pptProConversation && conversation.actions.listPptTemplates
          ? {
              listPptTemplates: conversation.actions.listPptTemplates,
              loadPptTemplatePreview: conversation.actions.loadPptTemplatePreview,
              importPptTemplate: conversation.actions.importPptTemplate,
              recompilePptTemplate: conversation.actions.recompilePptTemplate,
            }
          : undefined,
      leadingControl: undefined,
      externalOptimisticSubmission: optimisticSubmission,
      discardedGuidanceRevision: conversationState.discardedGuidanceRevision,
      discardedGuidance: conversationState.discardedGuidance,
      fixedSkillLabel: pptProConversation ? "PPT Pro" : undefined,
      followUpQueue: followUpQueueStore,
      historyRerunStatus: activeHistoryRerun?.status,
      historyStatus: thread
        ? conversationState.threadHistoryByThread[thread.id]
        : undefined,
      initialDraft,
      initialSkills: [],
      interactions,
      lockedSkillIds: [],
      models: conversationModels,
      navigationContainerRef,
      onActivityChange,
      onCreateProject: workspace.actions.createProjectForPlacement,
      onDraftChange,
      onDraftRecovery,
      onExternalOptimisticClear: onOptimisticSubmissionClear,
      onOpenProject: workspace.actions.openProjectForPlacement,
      onOpenProviderSettings,
      onPermissionModeChange: settings.actions.setPermissionDefault,
      onPlacementChange: workspace.actions.setPlacement,
      onResolveTransferStationItem,
      onTransferStationItemResult,
      permissionMode: permissionModeFromSettings(
        conversationState.settings?.permissions,
      ),
      placementFailure: workspaceState.placementFailure,
      placementValue,
      projects,
      renderWelcome,
      retainedHistoryForkId: retainedHistoryFork?.forkThreadId,
      selectedModelId: selectedConversationModelId,
      showModel: true,
      showReasoning: conversationState.settings?.privacy.showReasoning ?? true,
      showSkillPicker: !pptProConversation,
      statusBanners,
      tasksByProject: workspaceState.tasksByProject,
      thread,
      threads: conversationState.threads,
    }),
    [
      active,
      dataSourcesBusy,
      draftDataSources,
      conversationState.sourceAuthorityKey,
      conversationState.sourceServers,
      conversationState.sourceAccount,
      conversationState.sourceProviderCatalog,
      conversationState.sourceCatalogStatus,
      conversation.actions.listPptTemplates,
      conversation.actions.loadPptTemplatePreview,
      conversation.actions.importPptTemplate,
      conversation.actions.recompilePptTemplate,
      conversation.actions.readTaskDataSources,
      conversation.actions.writeTaskDataSources,
      activeHistoryRerun?.status,
      composerKey,
      recoveryRevision,
      conversationModels,
      conversationState.capabilities,
      conversationState.contextUsageByThread,
      conversationState.discardedGuidanceRevision,
      conversationState.discardedGuidance,
      conversationState.selectedModelId,
      conversationState.settings?.permissions,
      conversationState.settings?.privacy.showReasoning,
      conversationState.threadHistoryByThread,
      conversationState.threads,
      conversationWorkspaceActions,
      disabled,
      followUpQueueStore,
      initialDraft,
      interactions,
      onActivityChange,
      onDraftChange,
      onDraftRecovery,
      onOpenProviderSettings,
      onOptimisticSubmissionClear,
      onResolveTransferStationItem,
      onTransferStationItemResult,
      optimisticSubmission,
      placementValue,
      pptProConversation,
      pptProModel?.modelId,
      selectedConversationModelId,
      projects,
      renderWelcome,
      retainedHistoryFork?.forkThreadId,
      settings.actions.setPermissionDefault,
      statusBanners,
      thread,
      workspace.actions.createProjectForPlacement,
      workspace.actions.openProjectForPlacement,
      workspace.actions.setPlacement,
      workspaceState.placementFailure,
      workspaceState.tasksByProject,
    ],
  );
  const auxiliaryPanel = auxiliary.mode ? (
    <AuxiliaryContentPanel
      refreshContext={conversationState.sourceAuthorityKey}
      conversationId={draftThread ? null : conversationState.activeThreadId}
      mode={auxiliary.mode}
      onClose={auxiliary.closePanel}
      onModeChange={(mode) => {
        auxiliary.openMode(mode);
        setPreferredCompactOverlay("auxiliary");
      }}
      onOpenFilePath={openFilePath}
      previewController={previewTabs}
      onOpenWithDefault={(target) => openArtifactPath(target.path)}
      onOpenFiles={() => { fileWorkspace.explorer.openPanel(); setPreferredCompactOverlay("explorer"); }}
      reloadKey={previewReloadKey}
    />
  ) : null;
  const explorerPanel = fileWorkspace.explorer.open ? (
    <ConversationFileWorkspace
      refreshContext={conversationState.sourceAuthorityKey}
      key={conversationState.sourceAuthorityKey}
      active={active}
      conversationId={conversationState.activeThreadId}
      explorerController={fileWorkspace.explorer}
      onFileDeleted={previewTabs.removeWorkspaceFile}
      onFileRenamed={previewTabs.renameWorkspaceFile}
      onOpenPreview={openPreview}
      roots={fileWorkspace.roots}
      temporaryDraft={draftThread && placementValue.type === "temporary"}
      workspace={workspace}
    />
  ) : null;
  const conversationUtilities = (
    <div className="workbench-utilities">
      <div className="conversation-navigation-slot" ref={navigationContainerRef} />
      <ContextUsage
        usage={
          thread ? conversationState.contextUsageByThread[thread.id] : undefined
        }
      />
      <CompactControl
        compacting={compacting}
        loaded={Boolean(thread)}
        onCompact={() => {
          if (thread) conversation.actions.compact(thread.id);
        }}
        running={Boolean(runningTurn) || historyRerunPending}
      />
      <button
        aria-label="切换辅助面板"
        aria-pressed={auxiliary.mode !== null}
        className={`utility-button${auxiliary.mode ? " is-selected" : ""}`}
        onClick={() => {
          setPreferredCompactOverlay("auxiliary");
          auxiliary.togglePanel("browser");
        }}
        type="button"
      >
        <PanelRight aria-hidden="true" size={15} />
      </button>
      <button
        aria-label="切换文件树"
        aria-pressed={fileWorkspace.explorer.open}
        className={`utility-button${fileWorkspace.explorer.open ? " is-selected" : ""}`}
        onClick={() => {
          setPreferredCompactOverlay("explorer");
          fileWorkspace.explorer.toggle();
        }}
        type="button"
      >
        <Files aria-hidden="true" size={15} />
      </button>
    </div>
  );

  return (
    <>
      {active ? (
        <div className="window-titlebar-drag-region">
          {titlebarLeading}
          {conversationUtilities}
        </div>
      ) : null}
      {active ? workspaceLeading : null}
      <div className="conversation-surface" hidden={!active}>
        <ConversationWorkspaceLayout
          auxiliary={auxiliaryPanel}
          explorer={explorerPanel}
          main={
            <ConversationMainRegion
              key={workspaceRevision}
              workspaceProps={conversationWorkspaceProps}
            />
          }
          preferredCompactOverlay={preferredCompactOverlay}
        />
      </div>
    </>
  );
}

function historyRerunForThread(
  bySource: Record<string, HistoryRerunStatus>,
  threadId: string | null,
): { sourceThreadId: string; status: HistoryRerunStatus } | undefined {
  if (!threadId) return undefined;
  const direct = bySource[threadId];
  if (direct) return { sourceThreadId: threadId, status: direct };
  const forkEntry = Object.entries(bySource).find(
    ([, status]) => status.forkThreadId === threadId,
  );
  return forkEntry
    ? { sourceThreadId: forkEntry[0], status: forkEntry[1] }
    : undefined;
}
