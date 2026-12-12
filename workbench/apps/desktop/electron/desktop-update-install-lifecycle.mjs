import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export function createDesktopInstallLifecycleGate({ drainTimeoutMs = 2_000 } = {}) {
  let phase = "idle";
  let lifecycleTail = Promise.resolve();
  const activeRequests = new Map();

  const unavailable = (operation) => new Error(
    `Desktop lifecycle operation is unavailable during update installation: ${operation}.`,
  );

  return {
    isInstalling() {
      return phase !== "idle";
    },
    phase() {
      return phase;
    },
    activeWork() {
      const counts = new Map();
      for (const category of activeRequests.values()) {
        if (!category) continue;
        counts.set(category, Math.min(1_000_000, (counts.get(category) ?? 0) + 1));
      }
      return [...counts]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([category, count]) => ({ category, count }));
    },
    run(operation, task) {
      if (phase !== "idle") return Promise.reject(unavailable(operation));
      const execution = lifecycleTail.then(() => {
        if (phase !== "idle") throw unavailable(operation);
        return task();
      });
      lifecycleTail = execution.catch((error) => {
        // error-policy: best-effort lifecycle queue bookkeeping cannot replace the caller-visible operation failure
        recordElectronBestEffortFailure("desktop-update.lifecycle.queue", error);
      });
      return execution;
    },
    runConcurrent(operation, task, category = null) {
      if (phase !== "idle") return Promise.reject(unavailable(operation));
      const execution = Promise.resolve().then(() => {
        if (phase !== "idle") throw unavailable(operation);
        return task();
      });
      activeRequests.set(execution, category);
      void execution.finally(() => activeRequests.delete(execution)).catch((error) => {
        // error-policy: best-effort request-set bookkeeping cannot replace the caller-visible request failure
        recordElectronBestEffortFailure("desktop-update.lifecycle.request-set", error);
      });
      return execution;
    },
    runRecovery(operation, task) {
      if (phase !== "recovering") return Promise.reject(unavailable(operation));
      return Promise.resolve().then(() => task());
    },
    async beginInstall() {
      if (phase !== "idle") throw new Error("Desktop update installation is already in progress.");
      phase = "installing";
      await waitBounded(Promise.all([
        lifecycleTail,
        Promise.allSettled([...activeRequests.keys()]),
      ]), drainTimeoutMs);
    },
    beginRecovery() {
      if (phase === "recovering") return;
      if (phase !== "installing") {
        throw new Error("Desktop update recovery cannot start before installation freezes.");
      }
      phase = "recovering";
    },
    finishRecovery() {
      if (phase !== "recovering") {
        throw new Error("Desktop update recovery is not active.");
      }
      phase = "idle";
    },
  };
}

async function waitBounded(operation, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      operation,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function recoverDesktopAfterUpdateInstallFailure({
  beginRecovery = () => {},
  clearQuitPreparation,
  prepareRuntime,
  reloadRenderer,
  startLocalBackend,
}) {
  const recovery = await Promise.allSettled([
    Promise.resolve().then(() => prepareRuntime()),
  ]);
  if (recovery.every((result) => result.status === "fulfilled")) {
    beginRecovery();
    recovery.push(...await Promise.allSettled([
      Promise.resolve().then(() => startLocalBackend()),
    ]));
  }
  const failures = recovery.flatMap((result) => (
    result.status === "rejected" ? [result.reason] : []
  ));
  try {
    await reloadRenderer(failures);
  } catch (error) {
    failures.push(error);
    throw new AggregateError(failures, "Desktop update recovery failed.");
  }
  clearQuitPreparation();
  if (failures.length > 0) {
    throw new AggregateError(failures, "Desktop update recovery failed.");
  }
}
