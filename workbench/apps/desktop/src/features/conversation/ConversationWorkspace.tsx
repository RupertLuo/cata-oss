// Boundary: reusable Workbench conversation workspace; authority remains in the supplied adapter.

import { ArrowDown } from "lucide-react";
import { useMemo } from "react";

import { deliverableGroupsForThread } from "../artifacts/artifact-model";
import { Composer } from "../composer/Composer";
import { localizedCommandFailure } from "../../presentation/customer-error";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

import { ConversationNavigator } from "./ConversationNavigator";
import {
  ConversationTimeline,
  historyRerunLabel,
} from "./ConversationTimeline";
import { FollowUpQueue } from "./FollowUpQueue";
import { UnconfirmedGuidance } from "./UnconfirmedGuidance";
import type { ConversationWorkspaceProps } from "./conversation-workspace-types";
import { useConversationWorkspace } from "./useConversationWorkspace";
import "./ConversationWorkspace.css";

const HISTORICAL_MESSAGE_ACTIONS_AVAILABLE = false;

export type {
  ConversationDraftInput,
  ConversationWorkspaceActions,
  ConversationWorkspaceOptimisticSubmission,
  ConversationWorkspaceProps,
} from "./conversation-workspace-types";

export function ConversationWorkspace(props: ConversationWorkspaceProps) {
  const {
    actions,
    attachmentInputEnabled = true,
    capabilities,
    composerKey,
    contextUsage,
    disabled,
    fixedSkillLabel,
    historyRerunStatus,
    historyStatus,
    initialDraft,
    initialDraftPrompt = "",
    initialSkills = [],
    inputLabel,
    interactions,
    leadingControl,
    lockedSkillIds = [],
    maximumAttachmentLeaves = 32,
    models,
    onCreateProject,
    onDraftChange,
    onDraftRecovery,
    onDraftPromptChange,
    onOpenProject,
    onOpenProviderSettings,
    onResolveTransferStationItem,
    onTransferStationItemResult,
    onPermissionModeChange,
    onPlacementChange,
    permissionMode,
    placementFailure,
    placementValue,
    projects = [],
    renderWelcome,
    retainedHistoryForkId,
    selectedModelId,
    showAddButton = true,
    showContext = true,
    showModel = true,
    showPermissionMode = true,
    showPlacement = true,
    showReasoning = true,
    showSkillPicker = true,
    statusBanners,
    tasksByProject = {},
    thread,
  } = props;
  const workspace = useConversationWorkspace(props);
  // Deliverables are the files the assistant linked in its replies; see artifact-model.
  const deliverableGroups = useMemo(
    () => deliverableGroupsForThread(thread, workspace.artifacts),
    [thread, workspace.artifacts],
  );
  const historyRerunPending = Boolean(
    historyRerunStatus && !historyRerunStatus.failure,
  );

  return (
    <>
      {statusBanners}
      {historyRerunPending ? (
        <div
          aria-label="历史重新执行进度"
          className="history-rerun-progress"
          role="status"
        >
          {historyRerunLabel(historyRerunStatus)}
        </div>
      ) : null}
      {retainedHistoryForkId ? (
        <div className="history-rerun-recovery" role="status">
          历史消息未能重新执行；副本已保留为 {retainedHistoryForkId}
          ，原对话未改变。
        </div>
      ) : null}
      <div className={`conversation-workspace ${workspace.conversationMode}`}>
        {props.active && workspace.conversationMode === "is-active" ? (
          <ConversationNavigator
            artifactLoadFailed={workspace.artifactLoadFailed}
            artifactLoadFailure={workspace.artifactLoadFailure}
            deliverableGroups={deliverableGroups}
            containerRef={props.navigationContainerRef}
            instructions={workspace.instructions}
            key={thread?.id ?? "draft"}
            onDownloadArtifact={
              actions.onDownloadArtifact ?? (() => Promise.resolve())
            }
            onLocateInstruction={workspace.locateInstruction}
            onOpenFilePath={actions.onOpenFilePath}
            onRetryArtifacts={workspace.reloadArtifacts}
          />
        ) : null}
        <div className="conversation-stage">
          <div
            className="conversation-viewport"
            ref={workspace.scroll.viewportRef}
          >
            {workspace.conversationMode === "is-empty"
              ? (renderWelcome?.(workspace.injectDraft) ?? null)
              : null}
            {workspace.conversationMode === "is-active" ? (
              <ConversationTimeline
                artifacts={workspace.artifacts}
                contextUsage={contextUsage}
                historyRerunStatus={historyRerunStatus}
                historyStatus={historyStatus}
                interactions={interactions}
                itemLocatorRef={workspace.timelineItemLocatorRef}
                onAddToConversation={workspace.addMessageToConversation}
                onAnnotateGeneratedImage={workspace.annotateGeneratedImage}
                onDownloadArtifact={actions.onDownloadArtifact}
                onEditGeneratedImage={workspace.editGeneratedImage}
                onHistoricalRerun={
                  HISTORICAL_MESSAGE_ACTIONS_AVAILABLE &&
                  thread &&
                  actions.onHistoricalRerun
                    ? (itemId, prompt) =>
                        actions.onHistoricalRerun!(thread.id, itemId, prompt)
                    : undefined
                }
                onOpenFilePath={actions.onOpenFilePath}
                onLoadOlderHistory={
                  thread && actions.onLoadOlderHistory
                    ? () => actions.onLoadOlderHistory!(thread.id)
                    : undefined
                }
                onRespond={actions.onRespond}
                optimisticInput={workspace.optimisticInput}
                optimisticPrompt={workspace.optimisticPrompt}
                showReasoning={showReasoning}
                surface="main"
                thread={thread}
                virtualScrollControllerRef={
                  workspace.scroll.virtualScrollControllerRef
                }
                viewportRef={workspace.scroll.viewportRef}
              />
            ) : null}
            {workspace.conversationMode === "is-active" ? (
              <div aria-hidden="true" ref={workspace.scroll.bottomAnchorRef} />
            ) : null}
          </div>
          {!workspace.scroll.isAtBottom ? (
            <button
              aria-label="跳到最新消息"
              className="scroll-to-latest"
              onClick={() => workspace.scroll.scrollToBottom("smooth")}
              type="button"
            >
              <ArrowDown aria-hidden="true" size={16} />
            </button>
          ) : null}
        </div>
        <div className="composer-dock">
          {workspace.followUpError ? (
            <ErrorNotice
              compact
              context="后续消息发送失败"
              failure={localizedCommandFailure(workspace.followUpError)}
            />
          ) : null}
          <UnconfirmedGuidance
            items={workspace.unconfirmedGuidance}
            onDismiss={(id) => actions.onDismissDiscardedGuidance?.(id)}
            onResend={(id) => void actions.onResendDiscardedGuidance?.(id)}
          />
          <FollowUpQueue
            heldItemIds={workspace.followUpsHeldForCustomer}
            items={workspace.followUps}
            onDelete={workspace.deleteQueuedFollowUp}
            onGuide={(itemId) => void workspace.guideQueuedFollowUp(itemId)}
            steerable={Boolean(workspace.runningTurn)}
          />
          <Composer
            attachmentInputEnabled={attachmentInputEnabled}
            capabilities={capabilities}
            disabled={disabled}
            fixedSkillLabel={fixedSkillLabel}
            focusRevision={0}
            injectedDraft={workspace.composerDraft}
            initialDraft={initialDraft}
            initialReasoningEffort={thread?.reasoningEffort}
            initialPrompt={initialDraftPrompt}
            initialPermissionMode={permissionMode}
            onPermissionModeChange={onPermissionModeChange}
            initialSkills={initialSkills}
            inputLabel={inputLabel}
            key={composerKey}
            leadingControl={leadingControl}
            deliveryTemplates={props.deliveryTemplates}
            lockedSkillIds={lockedSkillIds}
            maximumAttachmentLeaves={maximumAttachmentLeaves}
            models={models}
            onCreateProject={onCreateProject}
            onDraftChange={onDraftChange}
            onDraftRecovery={onDraftRecovery}
            onInterrupt={() => {
              if (thread && workspace.runningTurn) {
                actions.onInterrupt(thread.id, workspace.runningTurn.id);
              }
            }}
            onModelChange={actions.onSelectModel}
            onOpenProject={onOpenProject}
            onOpenProviderSettings={onOpenProviderSettings}
            onPlacementChange={onPlacementChange}
            onPrewarm={actions.onPrewarm}
            onPromptChange={onDraftPromptChange}
            onReasoningEffortChange={
              thread ? actions.onReasoningEffortChange : undefined
            }
            onResolveTransferStationItem={onResolveTransferStationItem}
            onTransferStationItemResult={onTransferStationItemResult}
            onSend={workspace.send}
            placementFailure={placementFailure}
            placementValue={placementValue}
            projects={projects}
            running={Boolean(workspace.runningTurn)}
            selectedModelId={selectedModelId}
            showAddButton={showAddButton}
            showContext={
              showContext && workspace.conversationMode === "is-empty"
            }
            showModel={showModel}
            showPermissionMode={showPermissionMode}
            showPlacement={showPlacement}
            showSkillPicker={showSkillPicker}
            tasksByProject={tasksByProject}
          />
        </div>
      </div>
    </>
  );
}
