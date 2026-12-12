// Core regression: queued follow-up ownership, atomic claim and invalidation fencing.
// Fixture owner/isolation: this file owns its store instances; no shared state or DOM.
// Trigger: follow-up queue store, its invalidation fence or thread retirement changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/conversation/follow-up-queue-store.test.ts
// Does not prove Renderer wiring, Backend delivery or that the Runtime sampled the message.

import { describe, expect, it, vi } from "vitest";

import type { FollowUpDraft } from "./follow-up-queue";
import { FollowUpQueueStore } from "./follow-up-queue-store";

function draft(prompt: string): FollowUpDraft {
  return {
    attachments: [],
    permissionMode: "ask",
    prompt,
    reasoningEffort: "high",
    skills: [],
  };
}

describe("FollowUpQueueStore", () => {
  it("notifies subscribers and keeps queued drafts addressable per thread", () => {
    const store = new FollowUpQueueStore();
    const listener = vi.fn();
    store.subscribe(listener);

    const first = store.enqueue("thread-1", draft("先改结论"));
    const second = store.enqueue("thread-1", draft("再补数据"));

    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.queues()["thread-1"]?.map((item) => item.draft.prompt))
      .toEqual(["先改结论", "再补数据"]);
    expect(store.find("thread-1", second)?.draft.prompt).toBe("再补数据");
    expect(first).not.toBe(second);
  });

  it("refuses to claim a head a stale caller no longer owns", () => {
    const store = new FollowUpQueueStore();
    const head = store.enqueue("thread-1", draft("先改结论"));
    store.enqueue("thread-1", draft("再补数据"));
    store.delete("thread-1", head);

    expect(store.claimHead("thread-1", head)).toBeNull();
    expect(store.queues()["thread-1"]).toHaveLength(1);
    expect(store.claimHead("thread-1", store.queues()["thread-1"]![0]!.id)?.draft.prompt)
      .toBe("再补数据");
    expect(store.queues()["thread-1"]).toBeUndefined();
  });

  it("pauses queued drafts only after the first invalidation fence it observes", () => {
    const store = new FollowUpQueueStore();
    const before = store.enqueue("thread-1", draft("恢复前排队"));
    store.applyInvalidationFence("3:0");
    expect(store.paused.has(before)).toBe(false);

    store.applyInvalidationFence("4:0");
    expect(store.paused.has(before)).toBe(true);
    expect(store.queues()["thread-1"]).toHaveLength(1);
  });

  it("restores an in-flight follow-up to the head when discarded guidance invalidates it", () => {
    const store = new FollowUpQueueStore();
    store.applyInvalidationFence("0:0");
    const queued = store.enqueue("thread-1", draft("排队中"));
    const claimed = store.claimHead("thread-1", queued)!;
    store.pending.set(claimed.id, { threadId: "thread-1", item: claimed });
    store.dispatching.set("thread-1", "turn-1");

    store.applyInvalidationFence("0:1");

    expect(store.queues()["thread-1"]?.map((item) => item.draft.prompt)).toEqual(["排队中"]);
    expect(store.paused.has(claimed.id)).toBe(true);
    expect(store.pending.size).toBe(0);
    expect(store.dispatching.size).toBe(0);
  });

  it("retires queues whose task the customer archived or deleted, and reports the count", () => {
    const store = new FollowUpQueueStore();
    const kept = store.enqueue("thread-keep", draft("保留"));
    const removed = store.enqueue("thread-gone", draft("随任务删除"));
    store.blocked.set("thread-gone", removed);
    store.dispatching.set("thread-gone", "turn-9");
    store.paused.add(removed);

    expect(store.retireThreads(["thread-gone"])).toBe(1);

    expect(store.queues()["thread-gone"]).toBeUndefined();
    expect(store.queues()["thread-keep"]?.[0]?.id).toBe(kept);
    expect(store.blocked.has("thread-gone")).toBe(false);
    expect(store.dispatching.has("thread-gone")).toBe(false);
    expect(store.paused.has(removed)).toBe(false);
  });

  it("keeps a queue whose task merely left the visible list", () => {
    const store = new FollowUpQueueStore();
    store.enqueue("thread-1", draft("已归档或 hydration 在途"));

    // Archiving drops a thread from the active map before the archived list loads; that is not a
    // deletion, and neither is an in-flight hydration.
    store.retireThreads([]);
    store.retireThreads(["thread-other"]);

    expect(store.queues()["thread-1"]).toHaveLength(1);
  });

  it("keeps the queue of a task that only left the active list, then retires it on retirement", () => {
    const store = new FollowUpQueueStore();
    store.enqueue("thread-1", draft("归档后仍要保留"));

    // Reproduces the live regression: archiveThread removes the thread from `threads` and only
    // refreshes `archivedThreads` when the archived page was already loaded, so for a while the
    // task is in neither map. Retiring on that would silently drop the customer's instruction.
    expect(store.retireThreads([])).toBe(0);
    expect(store.queues()["thread-1"]).toHaveLength(1);

    expect(store.retireThreads(["thread-1"])).toBe(1);
    expect(store.queues()["thread-1"]).toBeUndefined();
  });
});
