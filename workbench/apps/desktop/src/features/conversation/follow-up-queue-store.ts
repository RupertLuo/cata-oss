import type { AppFailure } from "../../local-backend/app-failure";
import {
  claimNextFollowUp,
  deleteFollowUp,
  enqueueFollowUp,
  restoreFollowUp,
  type FollowUpDraft,
  type FollowUpItem,
  type FollowUpQueues,
} from "./follow-up-queue";

export interface PendingFollowUp {
  threadId: string;
  item: FollowUpItem;
}

/**
 * Queued follow-ups must outlive the conversation workspace remount that task switching and new
 * task commits perform (`key={workspaceRevision}`). Holding them in workspace React state dropped
 * every instruction still waiting for the running turn as soon as the customer opened another task,
 * with no failure and no way to recover the text. The owner keeps this store above that boundary;
 * the workspace only projects it.
 */
export class FollowUpQueueStore {
  readonly attemptGenerations = new Map<string, number>();
  readonly blocked = new Map<string, string>();
  readonly dispatching = new Map<string, string | null>();
  readonly paused = new Set<string>();
  readonly pending = new Map<string, PendingFollowUp>();
  #failures: Record<string, AppFailure> = {};
  #observedInvalidationFence: string | null = null;
  #queues: FollowUpQueues = {};
  #sequence = 0;
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly queues = (): FollowUpQueues => this.#queues;

  readonly failures = (): Record<string, AppFailure> => this.#failures;

  enqueue(threadId: string, draft: FollowUpDraft): string {
    const id = `follow-up-${threadId}-${++this.#sequence}`;
    this.#commitQueues(enqueueFollowUp(this.#queues, threadId, draft, id));
    return id;
  }

  find(threadId: string, itemId: string): FollowUpItem | undefined {
    return this.#queues[threadId]?.find((candidate) => candidate.id === itemId);
  }

  /**
   * Claims the queue head only while it still is the item the caller evaluated, so a concurrent
   * enqueue or delete can never be overwritten by a stale render snapshot.
   */
  claimHead(threadId: string, expectedItemId: string): FollowUpItem | null {
    if (this.#queues[threadId]?.[0]?.id !== expectedItemId) return null;
    const claimed = claimNextFollowUp(this.#queues, threadId);
    if (!claimed.item) return null;
    this.#commitQueues(claimed.queues);
    return claimed.item;
  }

  delete(threadId: string, itemId: string): void {
    this.#commitQueues(deleteFollowUp(this.#queues, threadId, itemId));
  }

  restore(threadId: string, item: FollowUpItem): void {
    this.#commitQueues(restoreFollowUp(this.#queues, threadId, item));
  }

  failThread(threadId: string, failure: AppFailure): void {
    this.#failures = { ...this.#failures, [threadId]: failure };
    this.#notify();
  }

  clearFailure(threadId: string): void {
    if (!(threadId in this.#failures)) return;
    const remaining = { ...this.#failures };
    delete remaining[threadId];
    this.#failures = remaining;
    this.#notify();
  }

  invalidationFence(): string | null {
    return this.#observedInvalidationFence;
  }

  /**
   * A lost response cannot prove whether the request ran. Retain every draft for explicit customer
   * handling and fence old callbacks instead of replaying them after hydration. The fence covers
   * both manual Local Backend recovery and guidance discarded by hydration or a resync.
   */
  applyInvalidationFence(fence: string): void {
    if (this.#observedInvalidationFence === fence) return;
    const firstObservation = this.#observedInvalidationFence === null;
    this.#observedInvalidationFence = fence;
    if (firstObservation) return;
    for (const queue of Object.values(this.#queues)) {
      for (const item of queue) this.paused.add(item.id);
    }
    const pending = [...this.pending.values()];
    for (const { item } of pending) this.paused.add(item.id);
    this.pending.clear();
    this.dispatching.clear();
    let next = this.#queues;
    for (const { threadId, item } of pending) {
      if (!next[threadId]?.some((candidate) => candidate.id === item.id)) {
        next = restoreFollowUp(next, threadId, item);
      }
    }
    this.#commitQueues(next);
  }

  /**
   * Retires the queues of tasks the customer archived or deleted, and reports how many unsent
   * follow-ups that discarded so the caller can say so.
   *
   * Only an explicit retirement counts. Absence from the thread map is not proof: archiving drops a
   * thread from it before the archived list loads, and a hydration can be in flight, so acting on
   * absence would silently discard unsent instructions — the loss this store exists to prevent.
   */
  retireThreads(retiredThreadIds: readonly string[]): number {
    const removed = retiredThreadIds.filter((threadId) => threadId in this.#queues);
    if (removed.length === 0) return 0;
    const discarded = removed.reduce(
      (total, threadId) => total + (this.#queues[threadId]?.length ?? 0),
      0,
    );
    let next = this.#queues;
    for (const threadId of removed) {
      for (const item of next[threadId] ?? []) {
        this.paused.delete(item.id);
        this.pending.delete(item.id);
      }
      const remaining = { ...next };
      delete remaining[threadId];
      next = remaining;
      this.attemptGenerations.delete(threadId);
      this.blocked.delete(threadId);
      this.dispatching.delete(threadId);
      this.clearFailure(threadId);
    }
    this.#commitQueues(next);
    return discarded;
  }

  #commitQueues(next: FollowUpQueues): void {
    if (next === this.#queues) return;
    this.#queues = next;
    this.#notify();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
