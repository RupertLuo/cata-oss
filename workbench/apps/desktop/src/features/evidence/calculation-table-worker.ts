import type { CalculationInput } from "./calculation-evidence";
import type { CalculationCells } from "./calculation-evaluator";

type TableInput = Extract<CalculationInput, { kind: "table" }>;
type Job = { start(): void; reject(error: Error): void; settled: boolean };
const pending: Job[] = [];
let running: Job | undefined;
const cancelled = () => new Error("计算来源读取已取消。");
function next() {
  if (running) return;
  const job = pending.shift();
  if (!job) return;
  if (job.settled) {
    next();
    return;
  }
  running = job;
  job.start();
}

/** A single worker owns both preflight and synchronous SheetJS; timeout/close terminates it. */
export function readCalculationTableInWorker(
  bytes: Uint8Array,
  extension: string,
  inputs: TableInput[],
  signal?: AbortSignal,
): Promise<CalculationCells> {
  if (signal?.aborted) return Promise.reject(cancelled());
  if (pending.length >= 2)
    return Promise.reject(new Error("计算解析繁忙，请稍后重试。"));
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error, cells?: CalculationCells) => {
      if (job.settled) return;
      job.settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker?.terminate();
      const queued = pending.indexOf(job);
      if (queued >= 0) pending.splice(queued, 1);
      if (running === job) running = undefined;
      if (error) reject(error);
      else resolve(cells!);
      next();
    };
    const abort = () => finish(cancelled());
    const job: Job = {
      settled: false,
      reject: (error) => finish(error),
      start: () => {
        if (signal?.aborted) {
          finish(cancelled());
          return;
        }
        try {
          worker = new Worker(
            new URL("./calculation-table-worker-entry.ts", import.meta.url),
            { type: "module" },
          );
          worker.onmessage = (event) =>
            event.data?.ok === true
              ? finish(undefined, event.data.cells)
              : finish(new Error(event.data?.message || "计算表格解析失败。"));
          worker.onerror = (event) => {
            event.preventDefault();
            finish(new Error("计算解析进程失败，请重试。"));
          };
          worker.onmessageerror = () =>
            finish(new Error("计算解析结果无法读取。"));
          const buffer = bytes.slice().buffer;
          worker.postMessage({ bytes: buffer, extension, inputs }, [buffer]);
        } catch {
          finish(new Error("当前环境无法启动隔离的计算解析进程。"));
        }
      },
    };
    // Includes time waiting for another active job; queued tabs cannot accumulate indefinite work.
    timer = setTimeout(
      () =>
        job.reject(
          new Error(
            "计算解析超过 8 秒，已停止；请缩小引用范围或单独查看原文件。",
          ),
        ),
      8000,
    );
    signal?.addEventListener("abort", abort, { once: true });
    pending.push(job);
    next();
  });
}
