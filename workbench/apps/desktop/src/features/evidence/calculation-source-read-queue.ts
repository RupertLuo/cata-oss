import { readFileBytes } from "../../platform/document-preview";

type Result = Awaited<ReturnType<typeof readFileBytes>>;
interface ReadJob {
  path: string;
  assertCurrent(): void;
  settled: boolean;
  settle(error?: unknown, result?: Result): void;
}
const pending: ReadJob[] = [];
let reading = false;

// An issued Host read is not cancellable. Its slot remains occupied until it
// settles; queued jobs can be removed immediately without starting another RPC.
async function next() {
  if (reading) return;
  const job = pending.shift();
  if (!job) return;
  reading = true;
  try {
    job.assertCurrent();
    const result = await readFileBytes(job.path);
    if (!job.settled) {
      job.assertCurrent();
      job.settle(undefined, result);
    }
  } catch (error) {
    job.settle(error);
  } finally {
    reading = false;
    void next();
  }
}

export function readCalculationSnapshotBytes(
  path: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<Result> {
  try {
    assertCurrent();
  } catch (error) {
    return Promise.reject(error);
  }
  if (signal?.aborted) return Promise.reject(new Error("计算来源读取已取消。"));
  if (pending.length >= 8)
    return Promise.reject(new Error("计算来源读取繁忙，请稍后重试。"));
  return new Promise((resolve, reject) => {
    const abort = () => job.settle(new Error("计算来源读取已取消。"));
    const job: ReadJob = {
      path,
      assertCurrent,
      settled: false,
      settle(error, result) {
        if (job.settled) return;
        job.settled = true;
        signal?.removeEventListener("abort", abort);
        const position = pending.indexOf(job);
        if (position >= 0) pending.splice(position, 1);
        if (error) reject(error);
        else resolve(result!);
      },
    };
    signal?.addEventListener("abort", abort, { once: true });
    pending.push(job);
    void next();
  });
}
