import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  PlacementTarget,
  TaskArchiveStrategy,
} from "../../../local-backend/contracts";

export type MaybePromise = Promise<unknown> | unknown;

export interface ConversationGroupCallbacks {
  isThreadUnread?: (threadId: string) => boolean;
  isThreadProtected: (threadId: string) => boolean;
  onArchiveGroup: (groupId: string, strategy: TaskArchiveStrategy) => MaybePromise;
  onArchiveThread?: (threadId: string) => MaybePromise;
  onDeleteThread: (threadId: string) => MaybePromise;
  onForkThread?: (threadId: string) => MaybePromise;
  onMoveThread?: (threadId: string, target: PlacementTarget) => MaybePromise;
  onNewThread?: (groupId: string) => void;
  onRenameGroup: (groupId: string, title: string) => MaybePromise;
  onRenameThread?: (threadId: string, title: string) => MaybePromise;
  onRollbackLastTurn?: (threadId: string) => MaybePromise;
  onSelectThread: (threadId: string) => void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => MaybePromise;
  onUnarchiveThread?: (threadId: string) => MaybePromise;
}

export function moveThread(
  callbacks: ConversationGroupCallbacks,
  threadId: string,
  target: PlacementTarget,
): MaybePromise {
  if (callbacks.onMoveThread) {
    return callbacks.onMoveThread(threadId, target);
  }
}

export function workspaceFailure(error: unknown, code: string, message: string): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message,
    action: "Refresh the workspace and retry.",
    retryable: true,
    diagnostic: null,
  });
}
