// Core regression: PPT upload count/byte budgets, ordered results and failure handle release.
// Fixture owner/isolation: this file owns bridge stubs, virtual files and individually settled upload promises.
// Trigger: changes to PPT import scheduling or host resource contract.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/ppt-pro/file-import-concurrency.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.

// Boundary: PPT Pro Renderer upload-concurrency regression tests; verifies bounded Local Backend ingress only.

import { afterEach, describe, expect, it, vi } from "vitest";

import { importPptProFiles } from "../../platform/ppt-pro-file-import";

describe("PPT Pro file import concurrency", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "catalystDesktop");
  });

  it("keeps at most three uploads active and returns input order after out-of-order completion", async () => {
    const files = Array.from({ length: 5 }, (_, index) => new File([String(index)], `brief-${index}.pdf`));
    const uploads = controlledUploads(files);
    const result = importPptProFiles(files, "reference");
    await Promise.all(uploads.started.slice(0, 3).map(({ promise }) => promise));
    expect(uploads.importFile).toHaveBeenCalledTimes(3);

    // Free the third slot first: completion order must not become result order.
    uploads.finish(2);
    await uploads.started[3].promise;
    uploads.finish(1);
    await uploads.started[4].promise;
    uploads.finish(4);
    uploads.finish(3);
    uploads.finish(0);

    const imported = await result;
    expect(uploads.peak()).toBe(3);
    expect(imported.map((file) => file.name)).toEqual(files.map((file) => file.name));
  });

  it("serializes three 100 MiB-equivalent files under the in-flight byte budget", async () => {
    const files = Array.from({ length: 3 }, (_, index) => virtualFile(`large-${index}.pdf`, 100 * 1024 * 1024));
    const uploads = controlledUploads(files);
    const result = importPptProFiles(files, "reference");
    for (let index = 0; index < files.length; index += 1) {
      await uploads.started[index].promise;
      expect(uploads.importFile).toHaveBeenCalledTimes(index + 1);
      uploads.finish(index);
    }
    expect(await result).toHaveLength(3);
    expect(uploads.peak()).toBe(1);
  });

  it("releases successful handles when another upload in the batch fails", async () => {
    const files = [virtualFile("ok.pdf", 60 * 1024 * 1024), virtualFile("bad.pdf", 60 * 1024 * 1024)];
    const releasePptProFile = vi.fn(async () => undefined);
    const importPptProFile = vi.fn(async (file: File) => {
      if (file.name === "bad.pdf") throw new Error("upload failed");
      return resource(file.name, 1);
    });
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: { importPptProFile, releasePptProFile },
    });

    await expect(importPptProFiles(files, "reference")).rejects.toThrow("upload failed");
    expect(releasePptProFile).toHaveBeenCalledWith(resource("ok.pdf", 1).id);
  });
});

function virtualFile(name: string, size: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { configurable: true, value: size });
  return file;
}

function resource(name: string, index: number) {
  const digest = index.toString(16).padStart(64, "0");
  return { id: `file-${digest}`, name, sha256: digest, sizeBytes: 1 };
}

// This file owns each completion signal and bridge; every test settles its admitted work.
function controlledUploads(files: File[]) {
  const started = files.map(() => deferred<void>());
  const results = files.map(() => deferred<ReturnType<typeof resource>>());
  let active = 0;
  let peak = 0;
  const importFile = vi.fn(async (file: File) => {
    const index = files.indexOf(file);
    active += 1;
    peak = Math.max(peak, active);
    started[index].resolve();
    try { return await results[index].promise; }
    finally { active -= 1; }
  });
  Object.defineProperty(window, "catalystDesktop", {
    configurable: true,
    value: { importPptProFile: importFile, releasePptProFile: vi.fn() },
  });
  return {
    started, importFile, peak: () => peak,
    finish: (index: number) => results[index].resolve(resource(files[index].name, index)),
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}
