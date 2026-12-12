import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { CSV_MAX_BYTES, CSV_WORKBOOK_MAX_BYTES, CSV_LIMIT_MESSAGE } from "./delimited-limits.mjs";

let active = false;
// No unbounded queue or multiple parsers competing for the desktop's memory.
export async function convertDelimitedWorkbook(operation, bytes, format) {
  if (bytes.length > (operation !== "export" ? CSV_MAX_BYTES : CSV_WORKBOOK_MAX_BYTES)) throw new Error(CSV_LIMIT_MESSAGE);
  if (active) throw new Error("正在处理另一个 CSV，请稍后重试。");
  active = true;
  let worker, timer;
  try {
    const workerPath = fileURLToPath(new URL("./delimited-worker.mjs", import.meta.url))
      .replace(/app\.asar([/\\])/u, "app.asar.unpacked$1");
    worker = new Worker(workerPath, {
      workerData: { operation, bytes, format },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("CSV 处理超时，请缩小文件或使用默认应用打开。")), 15_000);
      worker.once("message", message => message.error ? reject(new Error(message.error)) : resolve(message.result));
      worker.once("error", () => reject(new Error(CSV_LIMIT_MESSAGE)));
      worker.once("exit", () => reject(new Error("CSV 处理未完成，请重试或使用默认应用打开。")));
    });
    return { ...result, bytes: Buffer.from(result.bytes) };
  } finally {
    clearTimeout(timer);
    if (worker) await worker.terminate();
    active = false;
  }
}
