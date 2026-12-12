import type {
  PermissionMode,
  ReasoningEffort,
  SkillReference,
  TurnAttachment,
} from "../../local-backend/contracts";

export interface FollowUpDraft {
  prompt: string;
  skills: SkillReference[];
  attachments: TurnAttachment[];
  reasoningEffort: ReasoningEffort;
  permissionMode: PermissionMode;
}

export interface FollowUpItem {
  id: string;
  draft: FollowUpDraft;
}

export type FollowUpQueues = Record<string, FollowUpItem[]>;

export function enqueueFollowUp(
  queues: FollowUpQueues,
  threadId: string,
  draft: FollowUpDraft,
  id: string,
): FollowUpQueues {
  return {
    ...queues,
    [threadId]: [...(queues[threadId] ?? []), { id, draft }],
  };
}

export function claimNextFollowUp(
  queues: FollowUpQueues,
  threadId: string,
): { queues: FollowUpQueues; item: FollowUpItem | null } {
  const [item, ...remaining] = queues[threadId] ?? [];
  if (!item) return { queues, item: null };
  return {
    queues: replaceThreadQueue(queues, threadId, remaining),
    item,
  };
}

export function deleteFollowUp(
  queues: FollowUpQueues,
  threadId: string,
  itemId: string,
): FollowUpQueues {
  return replaceThreadQueue(
    queues,
    threadId,
    (queues[threadId] ?? []).filter((item) => item.id !== itemId),
  );
}

export function restoreFollowUp(
  queues: FollowUpQueues,
  threadId: string,
  item: FollowUpItem,
): FollowUpQueues {
  return {
    ...queues,
    [threadId]: [item, ...(queues[threadId] ?? [])],
  };
}

export function canSteerFollowUp(item: FollowUpItem): boolean {
  return item.draft.attachments.length === 0
    && item.draft.skills.length === 0;
}

function replaceThreadQueue(
  queues: FollowUpQueues,
  threadId: string,
  items: FollowUpItem[],
): FollowUpQueues {
  if (items.length > 0) return { ...queues, [threadId]: items };
  const next = { ...queues };
  delete next[threadId];
  return next;
}
