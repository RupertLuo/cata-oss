import { Worker } from "node:worker_threads";

export function preflightResolvedDataRootInWorker(
  resolution,
  { timeoutMs = 10_000, createWorker = defaultPreflightWorker } = {},
) {
  return runDataRootWorker(
    { operation: "preflight", resolution },
    { timeoutMs, createWorker },
  );
}

export function resolveDataRootInWorker(
  { appDataPath, environmentDataRoot },
  { timeoutMs = 10_000, createWorker = defaultResolveWorker } = {},
) {
  if (typeof appDataPath !== "string" || appDataPath.length === 0) {
    throw new TypeError("Data-root resolution requires appDataPath.");
  }
  return runDataRootWorker(
    { operation: "resolve", appDataPath, environmentDataRoot },
    { timeoutMs, createWorker },
  );
}

function runDataRootWorker(payload, { timeoutMs, createWorker }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("Data-root worker timeout must be positive.");
  }
  const resolving = payload.operation === "resolve";
  const operationLabel = resolving ? "resolution" : "preflight";
  const timeoutCode = resolving
    ? "data_root_resolution_timeout"
    : "data_root_preflight_timeout";
  const timeoutSupportCode = resolving
    ? "CAT-DATA-ROOT-RESOLUTION-TIMEOUT"
    : "CAT-DATA-ROOT-PREFLIGHT-TIMEOUT";
  const worker = createWorker(payload);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners?.();
      callback(value);
    };
    const timer = setTimeout(() => {
      void worker.terminate?.();
      const error = new Error(`Cata data-root ${operationLabel} timed out.`);
      error.code = timeoutCode;
      error.supportCode = timeoutSupportCode;
      finish(reject, error);
    }, timeoutMs);
    worker.once("message", (message) => {
      if (message?.ok === true) return finish(resolve, message.result);
      const error = new Error(
        message?.error?.message ?? `Cata data-root ${operationLabel} failed.`,
      );
      error.code = message?.error?.code ?? "data_root_unavailable";
      error.supportCode = message?.error?.supportCode ?? "CAT-DATA-ROOT-UNAVAILABLE";
      finish(reject, error);
    });
    worker.once("error", (error) => finish(reject, error));
    worker.once("exit", (code) => {
      finish(
        reject,
        new Error(
          `Cata data-root ${operationLabel} worker exited with code ${code}.`,
        ),
      );
    });
  });
}

function defaultPreflightWorker(payload) {
  return new Worker(new URL("./data-root-preflight-worker.mjs", import.meta.url), {
    workerData: payload,
  });
}

function defaultResolveWorker(payload) {
  return defaultPreflightWorker(payload);
}
