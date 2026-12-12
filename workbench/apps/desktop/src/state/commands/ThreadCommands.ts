import type {
  ReasoningEffort,
  InteractionResponse,
  PendingInteraction,
  PlacementResource,
  PlacementTarget,
  SkillReference,
  ThreadResource,
  ThreadStartRequest,
  TurnStartRequest,
  TurnStartResource,
  TurnSteerRequest,
} from "../../local-backend/contracts";
import type { CommandContext } from "./command-context";
import {
  ThreadLifecycleCommands,
  type ThreadHydrationToken,
} from "./ThreadLifecycleCommands";
import { ThreadHistoryCommands } from "./ThreadHistoryCommands";
import { TurnCommands } from "./TurnCommands";

interface ThreadCommandsOptions {
  onTurnTerminal?(threadId: string, turnId: string): void;
  onThreadMetadataChanged?(): void;
  acceptPlacementReadFailure(threadId: string, error: unknown): void;
  acceptPlacementReadSuccess(threadId: string): void;
  acceptWorkspaceMutationCommit?(): void;
  projectIdForThread(threadId: string): string | null;
  movePlacement(
    threadId: string,
    target: PlacementTarget,
  ): Promise<PlacementResource>;
}

export class ThreadCommands {
  readonly lifecycle: ThreadLifecycleCommands;
  readonly turns: TurnCommands;
  readonly history: ThreadHistoryCommands;

  constructor(
    context: CommandContext,
    options: ThreadCommandsOptions,
  ) {
    this.lifecycle = new ThreadLifecycleCommands(context, {
      onThreadMetadataChanged: options.onThreadMetadataChanged,
      acceptPlacementReadFailure: options.acceptPlacementReadFailure,
      acceptPlacementReadSuccess: options.acceptPlacementReadSuccess,
      acceptWorkspaceMutationCommit: options.acceptWorkspaceMutationCommit,
      projectIdForThread: options.projectIdForThread,
    });
    this.turns = new TurnCommands(context, {
      onTurnTerminal: options.onTurnTerminal,
      upsertThread: (thread, activate) =>
        this.lifecycle.upsertThread(thread, activate),
    });
    this.history = new ThreadHistoryCommands(context, {
      upsertThread: (thread, activate) =>
        this.lifecycle.upsertThread(thread, activate),
      readThread: (threadId) => this.lifecycle.readThread(threadId),
      startTurn: (threadId, request) =>
        this.turns.startTurn(threadId, request, { publishError: false }),
      movePlacement: options.movePlacement,
    });
  }

  startThread(
    request: ThreadStartRequest,
    options?: { activate?: boolean },
  ): Promise<ThreadResource> {
    return this.lifecycle.startThread(request, options);
  }

  renameThread(threadId: string, name: string): Promise<ThreadResource> {
    return this.lifecycle.renameThread(threadId, name);
  }

  updateThreadModel(
    threadId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<ThreadResource> {
    return this.lifecycle.updateThreadModel(threadId, modelId, reasoningEffort);
  }

  updateThreadReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<ThreadResource> {
    return this.lifecycle.updateThreadReasoningEffort(threadId, reasoningEffort);
  }

  setThreadPinned(threadId: string, pinned: boolean): Promise<void> {
    return this.lifecycle.setThreadPinned(threadId, pinned);
  }

  archiveThread(threadId: string): Promise<void> {
    return this.lifecycle.archiveThread(threadId);
  }

  unarchiveThread(threadId: string): Promise<ThreadResource> {
    return this.lifecycle.unarchiveThread(threadId);
  }

  readThread(threadId: string): Promise<ThreadResource> {
    return this.lifecycle.readThread(threadId);
  }

  openThread(threadId: string): Promise<ThreadResource> {
    return this.lifecycle.openThread(threadId);
  }

  loadOlderThreadHistory(threadId: string): Promise<void> {
    return this.lifecycle.loadOlderThreadHistory(threadId);
  }

  resumeThread(threadId: string): Promise<ThreadResource> {
    return this.lifecycle.resumeThread(threadId);
  }

  deleteThread(threadId: string): Promise<void> {
    return this.lifecycle.deleteThread(threadId);
  }

  selectThread(threadId: string): void {
    this.lifecycle.selectThread(threadId);
  }

  invalidateOpenAuthority(): void {
    this.lifecycle.invalidateOpenAuthority();
  }

  hydrateArchivedThreads(): Promise<void> {
    return this.lifecycle.hydrateArchivedThreads();
  }

  prewarmCapabilities(skills: SkillReference[]): Promise<void> {
    return this.turns.prewarmCapabilities(skills);
  }

  startTurn(
    threadId: string,
    request: TurnStartRequest,
  ): Promise<TurnStartResource> {
    return this.turns.startTurn(threadId, request);
  }

  steerTurn(
    threadId: string,
    turnId: string,
    request: TurnSteerRequest,
    fallback: TurnStartRequest,
  ): Promise<void> {
    return this.turns.steerTurn(
      threadId,
      turnId,
      request,
      fallback,
    );
  }

  resendDiscardedGuidance(id: string): Promise<void> {
    return this.turns.resendDiscardedGuidance(id);
  }

  dismissDiscardedGuidance(id: string): void {
    this.turns.dismissDiscardedGuidance(id);
  }

  guideTurn(
    threadId: string,
    turnId: string,
    replacement: TurnStartRequest,
  ): Promise<void> {
    return this.turns.guideTurn(threadId, turnId, replacement);
  }

  compactThread(threadId: string): Promise<void> {
    return this.turns.compactThread(threadId);
  }

  interruptTurn(threadId: string, turnId: string): Promise<void> {
    return this.turns.interruptTurn(threadId, turnId);
  }

  respondToInteraction(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void> {
    return this.turns.respondToInteraction(interaction, response);
  }

  forkThread(
    threadId: string,
    lastTurnId?: string,
  ): Promise<ThreadResource> {
    return this.history.forkThread(threadId, lastTurnId);
  }

  rerunFromMessage(
    threadId: string,
    itemId: string,
    replacementPrompt?: string,
  ): Promise<{ thread: ThreadResource; turn: TurnStartResource }> {
    return this.history.rerunFromMessage(
      threadId,
      itemId,
      replacementPrompt,
    );
  }

  rollbackLastTurn(threadId: string): Promise<ThreadResource> {
    return this.history.rollbackLastTurn(threadId);
  }

  beginHydration(threadId: string): ThreadHydrationToken {
    return this.lifecycle.beginHydration(threadId);
  }

  scheduleHydration(
    threadId: string,
    token: ThreadHydrationToken,
  ): Promise<void> {
    return this.lifecycle.scheduleHydration(threadId, token);
  }

  invalidateHydration(threadId: string): void {
    this.lifecycle.invalidateHydration(threadId);
  }

  invalidateAllHydrations(): void {
    this.lifecycle.invalidateAllHydrations();
    this.history.invalidate();
    this.turns.invalidate();
  }

  invalidateArchivedHydration(): void {
    this.lifecycle.invalidateArchivedHydration();
  }

  reactToTurnLifecycle(thread: ThreadResource | undefined): void {
    this.turns.reactToTurnLifecycle(thread);
  }

  refreshMissingTerminalTurn(
    threadId: string,
    turnId: string,
    projected: ThreadResource | undefined,
  ): void {
    this.lifecycle.refreshMissingTerminalTurn(threadId, turnId, projected);
  }

  clearCompletedInteractions(): void {
    this.turns.clearCompletedInteractions();
  }
}

export type { ThreadHydrationToken };
