import { describe, expect, it } from "vitest";

import {
  claimNextFollowUp,
  deleteFollowUp,
  enqueueFollowUp,
  restoreFollowUp,
  type FollowUpDraft,
  type FollowUpQueues,
} from "./follow-up-queue";

function draft(prompt: string): FollowUpDraft {
  return {
    prompt,
    skills: [],
    attachments: [],
    reasoningEffort: "high",
    permissionMode: "auto",
  };
}

describe("follow-up queue", () => {
  it("keeps FIFO order isolated by thread and claims an item only once", () => {
    let queues: FollowUpQueues = {};
    queues = enqueueFollowUp(queues, "thread-1", draft("one"), "follow-up-1");
    queues = enqueueFollowUp(queues, "thread-2", draft("other"), "follow-up-2");
    queues = enqueueFollowUp(queues, "thread-1", draft("two"), "follow-up-3");

    const first = claimNextFollowUp(queues, "thread-1");
    expect(first.item?.draft.prompt).toBe("one");
    expect(first.queues["thread-1"]?.map((item) => item.draft.prompt)).toEqual(["two"]);
    expect(claimNextFollowUp(first.queues, "thread-1").item?.draft.prompt).toBe("two");
    expect(first.queues["thread-2"]?.map((item) => item.draft.prompt)).toEqual(["other"]);
  });

  it("deletes a selected item and restores a failed claim to the front", () => {
    let queues: FollowUpQueues = {};
    queues = enqueueFollowUp(queues, "thread-1", draft("one"), "follow-up-1");
    queues = enqueueFollowUp(queues, "thread-1", draft("two"), "follow-up-2");

    const claimed = claimNextFollowUp(queues, "thread-1");
    const restored = restoreFollowUp(claimed.queues, "thread-1", claimed.item!);
    expect(restored["thread-1"]?.map((item) => item.draft.prompt)).toEqual(["one", "two"]);

    const deleted = deleteFollowUp(restored, "thread-1", "follow-up-1");
    expect(deleted["thread-1"]?.map((item) => item.draft.prompt)).toEqual(["two"]);
  });
});
