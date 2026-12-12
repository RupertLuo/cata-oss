import { describe, expect, it, vi } from "vitest";

import { createTransferStationClient } from "./client";

describe("Transfer Station client", () => {
  it("uses the dedicated routes and request IDs", async () => {
    const request = vi.fn().mockResolvedValue({ items: [] });
    const mutation = vi.fn().mockResolvedValue({ items: [] });
    const client = createTransferStationClient({
      request,
      mutation,
      segment: encodeURIComponent,
      contractError: () => new Error("contract"),
    });

    await client.list();
    await client.add({ kind: "rss", articleId: "rss-1", canonicalUrl: "https://e.test/1" }, "add-1");
    await client.remove("item/1", "remove-1");
    await client.clear("clear-1");
    await client.retry("item/1", "retry-1");

    expect(request).toHaveBeenCalledWith("/v1/transfer-station", expect.any(Function));
    expect(mutation.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      ["/v1/transfer-station/items", "POST", "add-1"],
      ["/v1/transfer-station/items/item%2F1", "DELETE", "remove-1"],
      ["/v1/transfer-station/items", "DELETE", "clear-1"],
      ["/v1/transfer-station/items/item%2F1/retry", "POST", "retry-1"],
    ]);
    expect(mutation.mock.calls[0]?.[3]).toEqual({
      kind: "rss",
      articleId: "rss-1",
      canonicalUrl: "https://e.test/1",
    });
  });
});


it("sends typed library mutations with confirmation and request IDs", async () => {
  const mutation = vi.fn().mockResolvedValue({ items: [] });
  const client = createTransferStationClient({ request: vi.fn(), mutation, segment: encodeURIComponent, contractError: () => new Error("contract") });
  const source = { kind: "file" as const, absolutePath: "/report.pdf" };
  await client.saveLibrary!(source, true, "save-1");
  await client.saveLibrary!(source, false, "save-2", "季度复盘 - 详细版会议纪要");
  await client.changeLibrary!(["library-1"], "removeReadlist", true, "change-1");
  expect(mutation.mock.calls.map((call) => call.slice(0,4))).toEqual([
    ["/v1/transfer-station/library/save", "POST", "save-1", { source, favorite: true }],
    ["/v1/transfer-station/library/save", "POST", "save-2", { source, favorite: false, title: "季度复盘 - 详细版会议纪要" }],
    ["/v1/transfer-station/library/change", "POST", "change-1", { itemIds: ["library-1"], action: "removeReadlist", confirmDelete: true }],
  ]);
});
