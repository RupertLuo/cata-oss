const RETRY_BASE_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
export const MAX_STARTUP_FAILURES = 3;
export const MAX_CRASHES_PER_WINDOW = 4;
export const CRASH_WINDOW_MS = 60_000;

export function createLocalBackendRecovery({
  start,
  reload,
  isAllowed = () => true,
  onAttemptFailure = () => undefined,
  onGiveUp = () => undefined,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof start !== "function" || typeof reload !== "function") {
    throw new TypeError("Local Backend recovery operations are required.");
  }
  let crashTimes = [];
  let recovery = null;
  let startupFailures = 0;
  let disposed = false;
  let pendingDelay = null;
  let crashGeneration = 0;
  let terminalResult = null;
  let manualOwners = 0;

  function wait(delayMs) {
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        if (pendingDelay?.timer === timer) pendingDelay = null;
        resolve(true);
      }, delayMs);
      timer?.unref?.();
      pendingDelay = { timer, resolve };
    });
  }

  async function giveUp(reason, error = undefined) {
    if (terminalResult) return terminalResult;
    terminalResult = { status: "gave-up", reason };
    if (pendingDelay) {
      clearTimer(pendingDelay.timer);
      const { resolve } = pendingDelay;
      pendingDelay = null;
      resolve(false);
    }
    try {
      await onGiveUp({
        reason,
        error,
        startupFailures,
        crashCount: crashTimes.length,
      });
    } catch {
      // error-policy: notification failure cannot restart an exhausted recovery loop
    }
    return terminalResult;
  }

  async function runRecovery({ reloadAfterStart }) {
    while (!disposed && !terminalResult && manualOwners === 0 && isAllowed()) {
      // Initial-start recovery has already counted the failed attempt that entered this loop;
      // crash recovery has not. Normalize both paths to 500, 1000, 2000... retry delays.
      const failuresAlreadyCounted = reloadAfterStart ? 0 : 1;
      const exponent = Math.max(
        Math.max(0, startupFailures - failuresAlreadyCounted),
        crashTimes.length - 1,
      );
      const delayMs = Math.min(
        RETRY_BASE_MS * 2 ** exponent,
        MAX_RETRY_DELAY_MS,
      );
      const targetCrashGeneration = crashGeneration;
      if (!(await wait(delayMs)) || disposed || manualOwners > 0 || !isAllowed()) {
        return terminalResult ?? { status: "cancelled" };
      }
      try {
        await start();
        if (manualOwners > 0 || disposed || !isAllowed()) return { status: "cancelled" };
        if (terminalResult) return terminalResult;
        if (crashGeneration !== targetCrashGeneration) continue;
        startupFailures = 0;
        if (reloadAfterStart) await reload();
        if (terminalResult) return terminalResult;
        if (crashGeneration !== targetCrashGeneration) continue;
        return { status: "recovered", delayMs };
      } catch (error) {
        if (manualOwners > 0 || disposed || !isAllowed()) return { status: "cancelled" };
        startupFailures += 1;
        try {
          onAttemptFailure({ error, startupFailures, delayMs });
        } catch {
          // error-policy: diagnostics cannot alter retry ownership
        }
        if (startupFailures >= MAX_STARTUP_FAILURES) {
          return giveUp("startup-failures", error);
        }
      }
    }
    return { status: "cancelled" };
  }

  function recoverAfterCrash() {
    if (terminalResult) return Promise.resolve(terminalResult);
    if (disposed || manualOwners > 0 || !isAllowed())
      return Promise.resolve({ status: "cancelled" });
    const timestamp = now();
    const cutoff = timestamp - CRASH_WINDOW_MS;
    crashTimes = crashTimes.filter((timestamp) => timestamp >= cutoff);
    crashTimes.push(timestamp);
    crashGeneration += 1;
    if (crashTimes.length >= MAX_CRASHES_PER_WINDOW) {
      return giveUp("crash-loop");
    }
    if (!recovery) {
      recovery = runRecovery({ reloadAfterStart: true }).finally(() => {
        recovery = null;
      });
    }
    return recovery;
  }

  function recoverInitialFailure(error) {
    if (terminalResult) return Promise.resolve(terminalResult);
    if (disposed || manualOwners > 0 || !isAllowed())
      return Promise.resolve({ status: "cancelled" });
    startupFailures += 1;
    try {
      onAttemptFailure({ error, startupFailures, delayMs: 0 });
    } catch {
      // error-policy: diagnostics cannot alter retry ownership
    }
    if (startupFailures >= MAX_STARTUP_FAILURES) {
      return giveUp("startup-failures", error);
    }
    if (!recovery) {
      recovery = runRecovery({ reloadAfterStart: false }).finally(() => {
        recovery = null;
      });
    }
    return recovery;
  }

  return {
    async runManualRecovery(task) {
      // Claim synchronously, before the caller awaits its lifecycle queue. A
      // pending automatic attempt must not reload a Renderer preserving drafts.
      manualOwners += 1;
      if (pendingDelay) {
        clearTimer(pendingDelay.timer);
        const { resolve } = pendingDelay;
        pendingDelay = null;
        resolve(false);
      }
      try {
        // An already-started native attempt retains ownership until it settles.
        // runRecovery observes the claim before attempting any subsequent reload.
        if (recovery) await recovery;
        return await task();
      } finally {
        manualOwners -= 1;
      }
    },
    dispose() {
      disposed = true;
      if (pendingDelay) {
        clearTimer(pendingDelay.timer);
        const { resolve } = pendingDelay;
        pendingDelay = null;
        resolve(false);
      }
    },
    recoverAfterCrash,
    recoverInitialFailure,
  };
}
