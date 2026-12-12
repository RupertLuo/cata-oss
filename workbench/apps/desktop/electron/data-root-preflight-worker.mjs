import { parentPort, workerData } from "node:worker_threads";

import { preflightResolvedDataRoot, resolveDataRoot } from "./data-root.mjs";

try {
  const result =
    workerData.operation === "resolve"
      ? resolveDataRoot({
          getPath(name) {
            if (name !== "appData") throw new Error("Unsupported worker app path.");
            return workerData.appDataPath;
          },
        }, {
          environment: {
            CATALYST_DATA_ROOT: workerData.environmentDataRoot ?? "",
          },
        })
      : preflightResolvedDataRoot(workerData.resolution);
  parentPort.postMessage({
    ok: true,
    result,
  });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      code: error?.code ?? null,
      message: error?.message ?? "Cata data-root preflight failed.",
      supportCode: error?.supportCode ?? "CAT-DATA-ROOT-UNAVAILABLE",
    },
  });
}
