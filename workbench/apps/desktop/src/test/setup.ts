import "@testing-library/jest-dom/vitest";

// Node 26 exposes an experimental global `localStorage` whose value is undefined unless
// `--localstorage-file` is supplied. That inherited global shadows JSDOM's Storage objects,
// so install isolated browser-compatible stores for every Vitest worker.
class MemoryStorage implements Storage {
  readonly #values = new Map<string, string>();

  get length() {
    return this.#values.size;
  }

  clear() {
    this.#values.clear();
  }

  getItem(key: string) {
    return this.#values.get(String(key)) ?? null;
  }

  key(index: number) {
    return [...this.#values.keys()][index] ?? null;
  }

  removeItem(key: string) {
    this.#values.delete(String(key));
  }

  setItem(key: string, value: string) {
    this.#values.set(String(key), String(value));
  }
}

Object.defineProperties(globalThis, {
  Storage: { configurable: true, value: MemoryStorage },
  localStorage: { configurable: true, value: new MemoryStorage() },
  sessionStorage: { configurable: true, value: new MemoryStorage() },
});
