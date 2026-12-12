interface AvatarCacheEntry {
  promise: Promise<string>;
  source: string | null;
}

export class WechatAvatarSessionCache {
  readonly #entries = new Map<string, AvatarCacheEntry>();
  #generation = 0;

  load(key: string, loader: () => Promise<Blob>): Promise<string> {
    const cached = this.#entries.get(key);
    if (cached) return cached.promise;

    const generation = this.#generation;
    const entry: AvatarCacheEntry = {
      promise: Promise.resolve().then(loader).then((blob) => {
        const source = URL.createObjectURL(blob);
        if (generation !== this.#generation || this.#entries.get(key) !== entry) {
          URL.revokeObjectURL(source);
          throw new Error("avatar_cache_invalidated");
        }
        entry.source = source;
        return source;
      }).catch((error) => {
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
        throw error;
      }),
      source: null,
    };
    this.#entries.set(key, entry);
    return entry.promise;
  }

  clear(): void {
    this.#generation += 1;
    for (const entry of this.#entries.values()) {
      if (entry.source) URL.revokeObjectURL(entry.source);
    }
    this.#entries.clear();
  }
}
