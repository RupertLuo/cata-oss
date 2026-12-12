import { parentPort, workerData } from "node:worker_threads";

import { executeNextStartDataRootRelocation } from "./data-root-relocation-executor.mjs";
import { processNextStartDataRootRelocation } from "./data-root-relocation-startup.mjs";
import { readDataRootRelocation } from "./data-root-relocation.mjs";

try {
  const result =
    workerData.operation === "inspect"
      ? await readDataRootRelocation(workerData.controlRoot)
      : await processNextStartDataRootRelocation({
          activeRoot: workerData.activeRoot,
          controlRoot: workerData.controlRoot,
          executeRelocation: executeNextStartDataRootRelocation,
        });
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      code: error?.code ?? "data_root_relocation_worker_failed",
      message: error?.message ?? "Cata data-root relocation failed.",
      supportCode: error?.supportCode ?? "CAT-DATA-ROOT-RELOCATION-FAILED",
    },
  });
}
