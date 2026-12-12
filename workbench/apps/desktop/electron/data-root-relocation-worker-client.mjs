import { Worker } from "node:worker_threads";

export const DATA_ROOT_RELOCATION_INSPECTION_TIMEOUT_MS = 10_000;
export const DATA_ROOT_RELOCATION_TIMEOUT_MS = 300_000;

export function inspectDataRootRelocationInWorker(
  controlRoot,
  {
    timeoutMs = DATA_ROOT_RELOCATION_INSPECTION_TIMEOUT_MS,
    createWorker = defaultWorker,
  } = {},
) {
  return runWorker(
    { operation: "inspect", controlRoot },
    {
      createWorker,
      timeoutMs,
      timeoutCode: "data_root_relocation_inspection_timeout",
      timeoutSupportCode: "CAT-DATA-ROOT-RELOCATION-INSPECTION-TIMEOUT",
    },
  );
}

export function processDataRootRelocationInWorker(
  { activeRoot, controlRoot },
  {
    timeoutMs = DATA_ROOT_RELOCATION_TIMEOUT_MS,
    createWorker = defaultWorker,
  } = {},
) {
  return runWorker(
    { operation: "process", activeRoot, controlRoot },
    {
      createWorker,
      timeoutMs,
      timeoutCode: "data_root_relocation_timeout",
      timeoutSupportCode: "CAT-DATA-ROOT-RELOCATION-TIMEOUT",
    },
  );
}

function runWorker(
  payload,
  { createWorker, timeoutMs, timeoutCode, timeoutSupportCode },
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError(
      "Data-root relocation worker timeout must be positive.",
    );
  }
  const worker = createWorker(payload);
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    const stopThen = async (callback, value) => {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(timer);
      worker.removeAllListeners?.();
      try {
        await worker.terminate();
      } catch (error) {
        settled = true;
        reject(error);
        return;
      }
      settled = true;
      callback(value);
    };
    const timer = setTimeout(() => {
      const error = new Error("Cata data-root relocation timed out.");
      error.code = timeoutCode;
      error.supportCode = timeoutSupportCode;
      void stopThen(reject, error);
    }, timeoutMs);
    worker.once("message", (message) => {
      if (message?.ok === true) {
        void stopThen(resolve, message.result);
        return;
      }
      const error = new Error(
        message?.error?.message ?? "Cata data-root relocation failed.",
      );
      error.code = message?.error?.code ?? "data_root_relocation_worker_failed";
      error.supportCode =
        message?.error?.supportCode ?? "CAT-DATA-ROOT-RELOCATION-FAILED";
      void stopThen(reject, error);
    });
    worker.once("error", (error) => void stopThen(reject, error));
    worker.once("exit", (code) => {
      if (stopping) return;
      const error = new Error(
        `Cata data-root relocation worker exited with code ${code}.`,
      );
      error.code = "data_root_relocation_worker_exit";
      error.supportCode = "CAT-DATA-ROOT-RELOCATION-FAILED";
      void stopThen(reject, error);
    });
  });
}

function defaultWorker(payload) {
  return new Worker(
    new URL("./data-root-relocation-worker.mjs", import.meta.url),
    { workerData: payload },
  );
}
