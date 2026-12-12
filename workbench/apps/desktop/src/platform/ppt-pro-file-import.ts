// Boundary: Renderer adapter for Local Backend-owned PPT Pro file resources; it exposes opaque IDs only
// and never returns, stores, or accepts host filesystem paths.

import { decodePptProFile, type PptProFile } from "../local-backend/ppt-pro/contracts";

export type PptProFileKind = "reference" | "source" | "template";
const MAX_CONCURRENT_PPT_PRO_UPLOADS = 3;
// A budget for how many bytes may be in flight at once, not a ceiling on any one file.
// `settleWithByteBudget` starts a file that exceeds it on its own rather than refusing it,
// so a large document is imported serially instead of being rejected.
const MAX_IN_FLIGHT_PPT_PRO_UPLOAD_BYTES = 100 * 1024 * 1024;

export async function pickPptProFiles(kind: PptProFileKind): Promise<PptProFile[]> {
  const values = await window.catalystDesktop.pickPptProFiles(kind);
  return (values ?? []).map(decodePptProFile);
}

export async function importPptProFiles(
  files: File[],
  kind: PptProFileKind,
): Promise<PptProFile[]> {
  // Size is only sanity checked here. Whether a file is too large to import depends on
  // whether its bytes must be read at all, which only the preload can tell: a file picked
  // from disk travels as a path and is never loaded.
  if (files.some((file) => !Number.isSafeInteger(file.size) || file.size <= 0)) {
    throw new Error("ppt_pro_file_invalid");
  }
  const outcomes = await settleWithByteBudget(
    files,
    MAX_CONCURRENT_PPT_PRO_UPLOADS,
    MAX_IN_FLIGHT_PPT_PRO_UPLOAD_BYTES,
    (file) => file.size,
    (file) => window.catalystDesktop.importPptProFile(file, kind),
  );
  const imported = outcomes.flatMap((outcome) => (
    outcome.status === "fulfilled" && outcome.value !== null
      ? [decodePptProFile(outcome.value)]
      : []
  ));
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure?.status === "rejected") {
    await Promise.allSettled(imported.map((file) => (
      window.catalystDesktop.releasePptProFile(file.id)
    )));
    throw failure.reason;
  }
  return imported;
}

async function settleWithByteBudget<T, R>(
  values: T[],
  countLimit: number,
  byteLimit: number,
  sizeOf: (value: T) => number,
  operation: (value: T) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  if (values.length === 0) return [];
  const results = new Array<PromiseSettledResult<R>>(values.length);
  return new Promise((resolve, reject) => {
    let activeBytes = 0;
    let activeCount = 0;
    let completed = 0;
    let nextIndex = 0;
    const launch = () => {
      while (nextIndex < values.length && activeCount < countLimit) {
        const value = values[nextIndex];
        const bytes = Math.max(1, sizeOf(value));
        if (activeCount > 0 && activeBytes + bytes > byteLimit) break;
        const index = nextIndex;
        nextIndex += 1;
        activeCount += 1;
        activeBytes += bytes;
        const settle = async () => {
          const [outcome] = await Promise.allSettled([
            Promise.resolve().then(() => operation(value)),
          ]);
          results[index] = outcome;
          activeCount -= 1;
          activeBytes -= bytes;
          completed += 1;
          if (completed === values.length) resolve(results);
          else launch();
        };
        void settle().catch(reject);
      }
    };
    launch();
  });
}

export async function releasePptProFile(fileId: string): Promise<void> {
  await window.catalystDesktop.releasePptProFile(fileId);
}
