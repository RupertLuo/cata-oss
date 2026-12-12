import { describe, expect, it, vi } from "vitest";

import type { ConversationImageThumbnail } from "../../platform/turn-attachments";
import { createConversationImageLoader } from "./conversation-image-loader";

function thumbnail(path: string): ConversationImageThumbnail {
  return {
    height: 288,
    modifiedAtMs: 10,
    name: path.split("/").at(-1) ?? "image.png",
    path,
    previewUrl: `data:image/png;base64,${path}`,
    width: 512,
  };
}

describe("createConversationImageLoader", () => {
  it("shares duplicate in-flight and cached thumbnail requests", async () => {
    const nativeLoad = vi.fn(async (path: string) => thumbnail(path));
    const load = createConversationImageLoader({ nativeLoad, now: () => 1_000 });

    const first = load("/images/chart.png");
    const second = load("/images/chart.png");

    expect(first).toBe(second);
    await expect(first).resolves.toEqual(thumbnail("/images/chart.png"));
    await expect(load("/images/chart.png")).resolves.toEqual(thumbnail("/images/chart.png"));
    expect(nativeLoad).toHaveBeenCalledOnce();
  });

  it("runs no more than four native thumbnail requests concurrently", async () => {
    let active = 0;
    let maximumActive = 0;
    const releases: Array<() => void> = [];
    const nativeLoad = vi.fn(async (path: string) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return thumbnail(path);
    });
    const load = createConversationImageLoader({ nativeLoad });
    const pending = Array.from({ length: 8 }, (_, index) => load(`/images/${index}.png`));

    await vi.waitFor(() => expect(nativeLoad).toHaveBeenCalledTimes(4));
    expect(maximumActive).toBe(4);
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(nativeLoad).toHaveBeenCalledTimes(8));
    releases.splice(0).forEach((release) => release());
    await Promise.all(pending);
    expect(maximumActive).toBe(4);
  });

  it("refreshes a successful entry after five minutes", async () => {
    let now = 1_000;
    const nativeLoad = vi.fn(async (path: string) => thumbnail(path));
    const load = createConversationImageLoader({ nativeLoad, now: () => now });

    await load("/images/chart.png");
    now += 5 * 60_000 - 1;
    await load("/images/chart.png");
    expect(nativeLoad).toHaveBeenCalledOnce();

    now += 2;
    await load("/images/chart.png");
    expect(nativeLoad).toHaveBeenCalledTimes(2);
  });

  it("does not cache null results or rejections", async () => {
    const recordFailure = vi.fn();
    const nativeLoad = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("decode failed"))
      .mockResolvedValueOnce(thumbnail("/images/chart.png"));
    const load = createConversationImageLoader({ nativeLoad, recordFailure });

    await expect(load("/images/chart.png")).resolves.toBeNull();
    await expect(load("/images/chart.png")).rejects.toThrow("decode failed");
    expect(recordFailure).toHaveBeenCalledWith(
      "conversation-image.thumbnail",
      expect.objectContaining({ message: "decode failed" }),
    );
    expect(recordFailure).toHaveBeenCalledTimes(1);
    await expect(load("/images/chart.png")).resolves.toEqual(thumbnail("/images/chart.png"));
    expect(nativeLoad).toHaveBeenCalledTimes(3);
  });

  it("evicts the least recently used renderer entry", async () => {
    const nativeLoad = vi.fn(async (path: string) => thumbnail(path));
    const load = createConversationImageLoader({ maxEntries: 2, nativeLoad });

    await load("/images/one.png");
    await load("/images/two.png");
    await load("/images/one.png");
    await load("/images/three.png");
    await load("/images/two.png");

    expect(nativeLoad.mock.calls.map(([path]) => path)).toEqual([
      "/images/one.png",
      "/images/two.png",
      "/images/three.png",
      "/images/two.png",
    ]);
  });
});
