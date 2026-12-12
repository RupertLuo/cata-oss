import {
  loadRendererFallbackWithTimeout,
  loadRendererWithRecovery,
  MAX_RENDERER_LOAD_ATTEMPTS,
} from "./renderer-load-recovery.mjs";

export const RENDERER_BACKEND_REQUEST_TIMEOUT_MS = 45_000;
export const RENDERER_BUSINESS_READY_TIMEOUT_MS = 20_000;

export function createRendererStartupReadinessRecovery({
  loadPrimary,
  loadFallback,
  recoverBeforeRetry = async () => undefined,
  cancelPrimary = () => undefined,
  cancelFallback = () => undefined,
  onAttemptFailure = () => undefined,
  onRecoveryFailure = () => undefined,
  onFallback = async () => undefined,
  onFailure = async () => undefined,
  backendRequestTimeoutMs = RENDERER_BACKEND_REQUEST_TIMEOUT_MS,
  businessReadyTimeoutMs = RENDERER_BUSINESS_READY_TIMEOUT_MS,
  attemptTimeoutMs = 20_000,
  recoveryTimeoutMs = 10_000,
  fallbackTimeoutMs = 10_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof loadPrimary !== "function" || typeof loadFallback !== "function") {
    throw new TypeError("Renderer startup recovery loaders are required.");
  }
  for (const timeout of [backendRequestTimeoutMs, businessReadyTimeoutMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1) {
      throw new TypeError("Renderer startup readiness timeouts must be positive integers.");
    }
  }

  let timer = null;
  let timerGeneration = 0;
  let recovering = false;
  let terminal = false;
  let phase = "idle";
  let activeRecovery = null;
  let primaryAttemptsUsed = 1;
  let resolveRecoveryReadiness = null;
  let rejectRecoveryReadiness = null;
  let backendStartedDuringRecovery = false;
  let backendReadyDuringRecovery = false;

  const clearWatchdog = () => {
    timerGeneration += 1;
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  const settleRecoveryReadiness = (error = null) => {
    const resolve = resolveRecoveryReadiness;
    const reject = rejectRecoveryReadiness;
    resolveRecoveryReadiness = null;
    rejectRecoveryReadiness = null;
    if (error) reject?.(error);
    else resolve?.();
  };

  const loadPrimaryUntilBusinessReady = async (attempt) => {
    await loadPrimary(attempt);
    if (terminal || backendStartedDuringRecovery) return;
    await new Promise((resolve, reject) => {
      resolveRecoveryReadiness = resolve;
      rejectRecoveryReadiness = reject;
    });
  };

  const cancelRecoveryPrimary = () => {
    try {
      cancelPrimary();
    } finally {
      settleRecoveryReadiness(new Error("Renderer readiness attempt was cancelled."));
    }
  };

  const recover = async (reason) => {
    if (recovering || terminal) return false;
    recovering = true;
    phase = "recovering";
    backendStartedDuringRecovery = false;
    backendReadyDuringRecovery = false;
    clearWatchdog();
    let resumeAfterRecovery = null;
    try {
      const remainingAttempts = Math.max(
        0,
        MAX_RENDERER_LOAD_ATTEMPTS - primaryAttemptsUsed,
      );
      const result = remainingAttempts === 0
        ? await loadRendererFallbackWithTimeout({
            loadFallback,
            cancelFallback,
            fallbackTimeoutMs,
          }).then(() => ({ status: "fallback", attempts: 0, failures: [] }))
        : await loadRendererWithRecovery({
            loadPrimary: loadPrimaryUntilBusinessReady,
            loadFallback,
            recoverBeforeRetry,
            cancelPrimary: cancelRecoveryPrimary,
            cancelFallback,
            onAttemptFailure,
            onRecoveryFailure,
            isCancelled: () => terminal,
            maxAttempts: remainingAttempts,
            attemptTimeoutMs,
            recoveryTimeoutMs,
            fallbackTimeoutMs,
          });
      if (terminal) return false;
      if (result.status === "fallback") {
        terminal = true;
        phase = "terminal";
        try {
          await onFallback({ reason, result });
        } catch (error) {
          await onFailure(error, { reason });
        }
      } else {
        primaryAttemptsUsed = Math.min(
          MAX_RENDERER_LOAD_ATTEMPTS,
          primaryAttemptsUsed + result.attempts,
        );
        if (backendReadyDuringRecovery) resumeAfterRecovery = "business-ready";
        else if (backendStartedDuringRecovery) resumeAfterRecovery = "backend-starting";
      }
    } catch (error) {
      if (!terminal) {
        terminal = true;
        phase = "terminal";
        await onFailure(error, { reason });
      }
    } finally {
      recovering = false;
      settleRecoveryReadiness();
    }
    if (!terminal && resumeAfterRecovery === "business-ready") {
      arm("business-ready", businessReadyTimeoutMs);
    } else if (!terminal && resumeAfterRecovery === "backend-starting") {
      phase = "backend-starting";
    }
    return true;
  };

  const startRecovery = (reason) => {
    if (activeRecovery) return activeRecovery;
    const operation = recover(reason);
    let tracked;
    tracked = operation.finally(() => {
      if (activeRecovery === tracked) activeRecovery = null;
    });
    activeRecovery = tracked;
    return tracked;
  };

  const arm = (reason, timeoutMs) => {
    if (terminal || recovering) return false;
    clearWatchdog();
    phase = reason;
    const generation = timerGeneration;
    timer = setTimer(() => {
      if (terminal || recovering || generation !== timerGeneration) return;
      timer = null;
      void startRecovery(reason);
    }, timeoutMs);
    timer?.unref?.();
    return true;
  };

  return {
    rendererLoaded(attempts = 1) {
      const observedAttempts =
        Number.isSafeInteger(attempts) && attempts >= 1
          ? Math.min(attempts, MAX_RENDERER_LOAD_ATTEMPTS)
          : 1;
      primaryAttemptsUsed = Math.max(primaryAttemptsUsed, observedAttempts);
      if (phase === "backend-starting" || phase === "business-ready") return true;
      return arm("backend-request", backendRequestTimeoutMs);
    },
    backendStartRequested() {
      if (terminal) return false;
      if (recovering) {
        backendStartedDuringRecovery = true;
        phase = "backend-starting";
        settleRecoveryReadiness();
        return true;
      }
      clearWatchdog();
      phase = "backend-starting";
      return true;
    },
    backendReady() {
      if (terminal) return false;
      if (recovering) {
        backendStartedDuringRecovery = true;
        backendReadyDuringRecovery = true;
        phase = "business-ready";
        settleRecoveryReadiness();
        return true;
      }
      return arm("business-ready", businessReadyTimeoutMs);
    },
    async backendFailed(error) {
      if (terminal) return false;
      terminal = true;
      phase = "terminal";
      clearWatchdog();
      settleRecoveryReadiness();
      await onFailure(error, { reason: "backend-failed" });
      return true;
    },
    businessReady() {
      if (terminal) return false;
      terminal = true;
      phase = "terminal";
      clearWatchdog();
      settleRecoveryReadiness();
      return true;
    },
    cancel() {
      terminal = true;
      phase = "terminal";
      clearWatchdog();
      if (recovering) {
        try {
          cancelRecoveryPrimary();
          cancelFallback();
        } catch {
          /* cancellation is best effort; the terminal state remains authoritative */
        }
      }
      return activeRecovery ?? Promise.resolve();
    },
  };
}
