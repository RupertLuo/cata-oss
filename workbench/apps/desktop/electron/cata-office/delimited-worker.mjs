import { parentPort, workerData } from "node:worker_threads";
import { importDelimitedWorkbook, exportDelimitedWorkbook, importLegacyWorkbook } from "./delimited-workbook.mjs";

try {
  const bytes = Buffer.from(workerData.bytes);
  const result = workerData.operation === "import"
    ? importDelimitedWorkbook(bytes, workerData.format)
    : workerData.operation === "legacyImport" ? importLegacyWorkbook(bytes) : { bytes: exportDelimitedWorkbook(bytes, workerData.format) };
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
