import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";

type MaybePromise<T = unknown> = Promise<T> | T;

export interface DeleteConversationGroupOptions {
  archiveGroup: (groupId: string, strategy: "reparentChildren") => MaybePromise;
  groupId: string;
  moveToProjectRoot: (threadId: string) => MaybePromise;
  threadIds: string[];
}

export type DeleteGroupResult =
  | { status: "deleted"; movedCount: number }
  | { status: "partial"; movedCount: number; failedCount: number; failure: AppFailure };

export async function deleteConversationGroup({
  archiveGroup,
  groupId,
  moveToProjectRoot,
  threadIds,
}: DeleteConversationGroupOptions): Promise<DeleteGroupResult> {
  let failedCount = 0;
  let firstFailure: AppFailure | null = null;
  let movedCount = 0;

  for (const threadId of threadIds) {
    try {
      await moveToProjectRoot(threadId);
      movedCount += 1;
    } catch (error) {
      recordFailure("workspace.group.thread-move", error);
      firstFailure ??= toAppFailure(error, {
        status: null,
        code: "thread_move_failed",
        message: "A conversation could not be moved out of the group.",
        action: "Refresh the workspace and retry.",
        retryable: true,
        diagnostic: null,
      });
      failedCount += 1;
    }
  }

  if (failedCount > 0 && firstFailure) {
    return { status: "partial", failedCount, failure: firstFailure, movedCount };
  }

  await archiveGroup(groupId, "reparentChildren");
  return { status: "deleted", movedCount };
}
