import { describe, expect, it, vi } from "vitest";

import { createHomeClient } from "./client";

describe("HomeClient", () => {
  it("uses encoded Home endpoints and forwards exact mutation bodies and request IDs", async () => {
    const request = vi.fn(async () => undefined);
    const mutation = vi.fn(async () => undefined);
    const client = createHomeClient({
      request: request as never,
      mutation: mutation as never,
      segment: encodeURIComponent,
      contractError: () => new Error("contract"),
    });

    const searchAbort = new AbortController();
    await client.marketSearch!("腾讯", searchAbort.signal);
    expect(request).toHaveBeenCalledWith("/v1/market/search?q=%E8%85%BE%E8%AE%AF", expect.any(Function), searchAbort.signal);
    await client.financing!({ company: "示例&公司", cursor: "a+/=" }, searchAbort.signal);
    expect(request).toHaveBeenCalledWith("/v1/financing?company=%E7%A4%BA%E4%BE%8B%26%E5%85%AC%E5%8F%B8&cursor=a%2B%2F%3D", expect.any(Function), searchAbort.signal);
    await client.list();
    await client.start({ thread: {}, turn: {} } as never, "start-1");
    await client.select("thread/1", "select-1");
    await client.startTurn("thread/1", {} as never, "turn-1");
    await client.rerun("thread/1", "item-1", undefined, "rerun-1");
    await client.startSideConversation(
      "thread/1",
      { thread: {}, turn: {} } as never,
      "side-start-1",
    );
    await client.startSideTurn("side/1", {} as never, "side-turn-1");
    await client.steerTurn("thread/1", "turn/1", { prompt: "调整" }, "steer-1");
    await client.rename("thread/1", "新名称", "rename-1");
    await client.delete("thread/1", "delete-1");

    expect(request).toHaveBeenCalledWith(
      "/v1/selected-channel/home/conversations",
      expect.any(Function),
      undefined,
    );
    expect(mutation.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ["/v1/selected-channel/home/conversations", "POST", "start-1", {
        thread: {},
        turn: {},
      }],
      ["/v1/selected-channel/home/selection", "POST", "select-1", {
        threadId: "thread/1",
      }],
      [
        "/v1/selected-channel/home/conversations/thread%2F1/turns",
        "POST",
        "turn-1",
        {},
      ],
      [
        "/v1/selected-channel/home/conversations/thread%2F1/reruns",
        "POST",
        "rerun-1",
        { itemId: "item-1" },
      ],
      [
        "/v1/selected-channel/home/conversations/thread%2F1/side-conversations",
        "POST",
        "side-start-1",
        { thread: {}, turn: {} },
      ],
      [
        "/v1/selected-channel/home/side-conversations/side%2F1/turns",
        "POST",
        "side-turn-1",
        {},
      ],
      [
        "/v1/selected-channel/home/conversations/thread%2F1/turns/turn%2F1/steer",
        "POST",
        "steer-1",
        { prompt: "调整" },
      ],
      [
        "/v1/selected-channel/home/conversations/thread%2F1/name",
        "POST",
        "rename-1",
        { name: "新名称" },
      ],
      [
        "/v1/selected-channel/home/conversations/thread%2F1",
        "DELETE",
        "delete-1",
      ],
    ]);
  });

  it("maps decoder failures to the transport contract error", async () => {
    const contract = new Error("contract");
    const client = createHomeClient({
      request: (async (_path: string, decode: (value: unknown) => unknown) => (
        decode({ data: [], selectedThreadId: null, secret: true })
      )) as never,
      mutation: vi.fn() as never,
      segment: encodeURIComponent,
      contractError: () => contract,
    });

    await expect(client.list()).rejects.toBe(contract);
  });
});


it("sends only bounded event hints through the media-priority endpoint", async () => {
  const mutation = vi.fn(async () => undefined);
  const client = createHomeClient({ request: vi.fn(), mutation: mutation as never, segment: encodeURIComponent, contractError: () => new Error("contract") });
  await client.prioritizeFeedMedia!(["visible-event"], "media-1");
  expect(mutation).toHaveBeenCalledWith("/v1/home-feed/media-priority", "POST", "media-1", { eventIds: ["visible-event"] });
});
