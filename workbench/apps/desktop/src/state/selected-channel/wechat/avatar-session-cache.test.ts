import { afterEach, describe, expect, it, vi } from "vitest";

import { WechatAvatarSessionCache } from "./avatar-session-cache";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WechatAvatarSessionCache", () => {
  it("coalesces repeated loads and revokes the retained URL when cleared", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:catalyst/avatar");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const loader = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
    const cache = new WechatAvatarSessionCache();

    const [first, second] = await Promise.all([
      cache.load("account:1", loader),
      cache.load("account:1", loader),
    ]);
    const third = await cache.load("account:1", loader);

    expect(first).toBe("blob:catalyst/avatar");
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(loader).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();

    cache.clear();
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:catalyst/avatar");
  });

  it("does not cache failed loads", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:catalyst/retry");
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(new Blob(["image"], { type: "image/png" }));
    const cache = new WechatAvatarSessionCache();

    await expect(cache.load("account:1", loader)).rejects.toThrow("unavailable");
    await expect(cache.load("account:1", loader)).resolves.toBe("blob:catalyst/retry");

    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("revokes a late result and rejects it after the cache is cleared", async () => {
    const pending = deferred<Blob>();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:catalyst/late");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const cache = new WechatAvatarSessionCache();

    const load = cache.load("account:1", () => pending.promise);
    cache.clear();
    pending.resolve(new Blob(["image"], { type: "image/png" }));

    await expect(load).rejects.toThrow("avatar_cache_invalidated");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:catalyst/late");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
