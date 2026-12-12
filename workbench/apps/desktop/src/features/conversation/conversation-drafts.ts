import {
  copyConversationDraft,
  type ConversationDraftSnapshot,
  type ConversationDraftUpdater,
} from "../composer/conversation-draft";

export type {
  ConversationDraftSnapshot,
  ConversationDraftUpdater,
} from "../composer/conversation-draft";
export { copyConversationDraft } from "../composer/conversation-draft";

export const NEW_TASK_DRAFT_KEY = "new-task" as const;
export type ConversationDraftKey = typeof NEW_TASK_DRAFT_KEY | `thread:${string}`;
export interface ConversationDraftSession {
  readonly initialDraft: ConversationDraftSnapshot | undefined;
  readonly key: ConversationDraftKey;
  activate(): boolean;
  recover(update: ConversationDraftUpdater): ConversationDraftSnapshot | undefined;
  write(draft: ConversationDraftSnapshot): boolean;
}

export function threadConversationDraftKey(threadId: string): ConversationDraftKey {
  return `thread:${threadId}`;
}

export class ConversationDraftRegistry {
  readonly #activeSessions = new Map<ConversationDraftKey, object>();
  readonly #drafts = new Map<ConversationDraftKey, ConversationDraftSnapshot>();
  readonly #epochs = new Map<ConversationDraftKey, number>();
  #liveThreadIds: ReadonlySet<string> | null = null;

  read(key: ConversationDraftKey): ConversationDraftSnapshot | undefined {
    const draft = this.#drafts.get(key);
    return draft ? copyConversationDraft(draft) : undefined;
  }

  write(key: ConversationDraftKey, draft: ConversationDraftSnapshot): void {
    this.#drafts.set(key, copyConversationDraft(draft));
  }

  openSession(key: ConversationDraftKey): ConversationDraftSession {
    const epoch = this.#epoch(key);
    const token = {};
    return {
      activate: () => {
        if (!this.#isLive(key) || this.#epoch(key) !== epoch) return false;
        this.#activeSessions.set(key, token);
        return true;
      },
      initialDraft: this.read(key),
      key,
      recover: (update) => {
        if (!this.#isLive(key) || this.#epoch(key) !== epoch) return undefined;
        const current = this.#drafts.get(key);
        if (!current) return undefined;
        const recovered = copyConversationDraft(update(copyConversationDraft(current)));
        this.#drafts.set(key, recovered);
        return copyConversationDraft(recovered);
      },
      write: (draft) => {
        if (!this.#isLive(key)
          || this.#epoch(key) !== epoch
          || this.#activeSessions.get(key) !== token) return false;
        this.#drafts.set(key, copyConversationDraft(draft));
        return true;
      },
    };
  }

  delete(key: ConversationDraftKey): void {
    this.#drafts.delete(key);
    this.#activeSessions.delete(key);
    this.#epochs.set(key, this.#epoch(key) + 1);
  }

  pruneThreads(liveThreadIds: ReadonlySet<string>): void {
    this.#liveThreadIds = new Set(liveThreadIds);
    for (const key of this.#drafts.keys()) {
      if (key === NEW_TASK_DRAFT_KEY) continue;
      if (!liveThreadIds.has(key.slice("thread:".length))) this.delete(key);
    }
    for (const key of this.#activeSessions.keys()) {
      if (key === NEW_TASK_DRAFT_KEY) continue;
      if (!liveThreadIds.has(key.slice("thread:".length))) this.#activeSessions.delete(key);
    }
  }

  #isLive(key: ConversationDraftKey): boolean {
    return key === NEW_TASK_DRAFT_KEY
      || this.#liveThreadIds === null
      || this.#liveThreadIds.has(key.slice("thread:".length));
  }

  #epoch(key: ConversationDraftKey): number {
    return this.#epochs.get(key) ?? 0;
  }
}
