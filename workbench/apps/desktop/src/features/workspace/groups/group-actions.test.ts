import { describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-error";
import { deleteConversationGroup } from "./group-actions";

describe("deleteConversationGroup", () => {
  it("moves every direct conversation to the project root before archiving the group", async () => {
    const calls: string[] = [];
    const moveThread = vi.fn(async (threadId: string) => {
      calls.push(`move:${threadId}`);
    });
    const archiveGroup = vi.fn(async () => {
      calls.push("archive");
    });

    const result = await deleteConversationGroup({
      archiveGroup,
      groupId: "group-1",
      moveToProjectRoot: moveThread,
      threadIds: ["thread-1", "thread-2"],
    });

    expect(calls).toEqual(["move:thread-1", "move:thread-2", "archive"]);
    expect(moveThread).toHaveBeenNthCalledWith(1, "thread-1");
    expect(archiveGroup).toHaveBeenCalledWith("group-1", "reparentChildren");
    expect(result).toEqual({ status: "deleted", movedCount: 2 });
  });

  it("keeps the group when any conversation cannot be moved", async () => {
    const archiveGroup = vi.fn();
    const moveThread = vi.fn(async (threadId: string) => {
      if (threadId === "thread-2") throw new LocalApiError(409, {
        code: "thread_move_conflict",
        message: "The conversation placement changed.",
        action: "Refresh the workspace and retry.",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "thread_move_conflict",
          rawMessage: "thread revision 41 is stale",
          rawAction: null,
        },
      });
    });

    const result = await deleteConversationGroup({
      archiveGroup,
      groupId: "group-1",
      moveToProjectRoot: moveThread,
      threadIds: ["thread-1", "thread-2", "thread-3"],
    });

    expect(archiveGroup).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: "partial",
      failedCount: 1,
      movedCount: 2,
      failure: expect.objectContaining({
        code: "thread_move_conflict",
        diagnostic: expect.objectContaining({ rawMessage: "thread revision 41 is stale" }),
      }),
    });
  });

  it("archives an empty group without attempting a move", async () => {
    const archiveGroup = vi.fn(async () => undefined);
    const moveToProjectRoot = vi.fn();

    await expect(deleteConversationGroup({
      archiveGroup,
      groupId: "empty-group",
      moveToProjectRoot,
      threadIds: [],
    })).resolves.toEqual({ status: "deleted", movedCount: 0 });

    expect(moveToProjectRoot).not.toHaveBeenCalled();
    expect(archiveGroup).toHaveBeenCalledWith("empty-group", "reparentChildren");
  });

  it("retries an archive failure without moving already-projected conversations again", async () => {
    const moveToProjectRoot = vi.fn(async () => undefined);
    const archiveGroup = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);

    await expect(deleteConversationGroup({
      archiveGroup,
      groupId: "group-1",
      moveToProjectRoot,
      threadIds: ["thread-1"],
    })).rejects.toThrow("offline");
    await expect(deleteConversationGroup({
      archiveGroup,
      groupId: "group-1",
      moveToProjectRoot,
      threadIds: [],
    })).resolves.toEqual({ status: "deleted", movedCount: 0 });

    expect(moveToProjectRoot).toHaveBeenCalledTimes(1);
    expect(archiveGroup).toHaveBeenCalledTimes(2);
  });
});
