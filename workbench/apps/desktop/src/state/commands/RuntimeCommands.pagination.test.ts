import { describe, expect, it, vi } from "vitest";

import type { ThreadSummaryResource } from "../../local-backend/contracts";
import { listAllThreadMetadata, listAllThreads } from "./thread-list-pagination";

function thread(id: string): ThreadSummaryResource {
  return {
    id,
    name: id,
    preview: id,
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: `/workspace/${id}`,
  };
}

describe("active customer thread hydration", () => {
  it("loads every page so histories beyond the first 100 remain visible", async () => {
    const first = Array.from({ length: 100 }, (_, index) => thread(`thread-${index + 1}`));
    const second = Array.from({ length: 37 }, (_, index) => thread(`thread-${index + 101}`));
    const listThreads = vi.fn()
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: first,
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: second,
        nextCursor: null,
      });

    const result = await listAllThreads({ listThreads }, false);

    expect(result.data).toHaveLength(137);
    expect(result.data.at(-1)?.id).toBe("thread-137");
    expect(listThreads).toHaveBeenNthCalledWith(1, { archived: false, limit: 100 });
    expect(listThreads).toHaveBeenNthCalledWith(2, {
      archived: false,
      cursor: "page-2",
      limit: 100,
    });
  });

  it("fails closed on repeated cursors or duplicate thread identities", async () => {
    const repeatedCursor = vi.fn()
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [thread("thread-1")],
        nextCursor: "same",
      })
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [thread("thread-2")],
        nextCursor: "same",
      });
    await expect(listAllThreads({ listThreads: repeatedCursor }, false))
      .rejects.toThrow("repeated its cursor");

    const duplicate = vi.fn()
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [thread("thread-1")],
        nextCursor: "next",
      })
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [thread("thread-1")],
        nextCursor: null,
      });
    await expect(listAllThreads({ listThreads: duplicate }, true))
      .rejects.toThrow("duplicate thread");
  });

  it("keeps metadata requests within the Local API 100-thread contract", async () => {
    const listThreadMetadata = vi.fn(async (threadIds: string[]) => ({
      data: threadIds.map((threadId) => ({ threadId, pinned: false })),
    }));
    const ids = Array.from({ length: 237 }, (_, index) => `thread-${index + 1}`);

    const result = await listAllThreadMetadata({ listThreadMetadata }, ids);

    expect(result.data).toHaveLength(237);
    expect(listThreadMetadata.mock.calls.map(([page]) => page.length)).toEqual([100, 100, 37]);
  });
});
