export const MAX_RENDERER_LOAD_ATTEMPTS = 3;
export const RENDERER_LOAD_ATTEMPT_TIMEOUT_MS = 20_000;
export const RENDERER_CACHE_RECOVERY_TIMEOUT_MS = 10_000;
export const RENDERER_FALLBACK_LOAD_TIMEOUT_MS = 10_000;

export async function loadRendererWithRecovery({
  loadPrimary,
  loadFallback,
  onAttemptFailure = () => undefined,
  recoverBeforeRetry = async () => undefined,
  onRecoveryFailure = () => undefined,
  cancelPrimary = () => undefined,
  cancelFallback = () => undefined,
  isCancelled = () => false,
  maxAttempts = MAX_RENDERER_LOAD_ATTEMPTS,
  attemptTimeoutMs = RENDERER_LOAD_ATTEMPT_TIMEOUT_MS,
  recoveryTimeoutMs = RENDERER_CACHE_RECOVERY_TIMEOUT_MS,
  fallbackTimeoutMs = RENDERER_FALLBACK_LOAD_TIMEOUT_MS,
} = {}) {
  if (typeof loadPrimary !== "function" || typeof loadFallback !== "function") {
    throw new TypeError("Renderer recovery loaders are required.");
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError(
      "Renderer recovery attempts must be a positive integer.",
    );
  }
  for (const timeout of [attemptTimeoutMs, recoveryTimeoutMs, fallbackTimeoutMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1) {
      throw new TypeError("Renderer recovery timeouts must be positive integers.");
    }
  }

  const failures = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfCancelled(isCancelled);
    try {
      await boundedOperation(() => loadPrimary(attempt), attemptTimeoutMs, cancelPrimary);
      return { status: "loaded", attempts: attempt, failures };
    } catch (error) {
      throwIfCancelled(isCancelled);
      failures.push(error);
      try {
        onAttemptFailure({ attempt, error, maxAttempts });
      } catch {
        // error-policy: diagnostic callbacks cannot disable the visible recovery path
      }
      if (attempt < maxAttempts) {
        try {
          await boundedOperation(
            () => recoverBeforeRetry({ attempt, error, maxAttempts }),
            recoveryTimeoutMs,
          );
        } catch (recoveryError) {
          try {
            onRecoveryFailure({ attempt, error: recoveryError, maxAttempts });
          } catch {
            // error-policy: cache diagnostics cannot disable the remaining load attempts
          }
        }
      }
    }
  }

  throwIfCancelled(isCancelled);
  try {
    await loadRendererFallbackWithTimeout({
      loadFallback,
      cancelFallback,
      fallbackTimeoutMs,
    });
  } catch (fallbackError) {
    throw new AggregateError(
      [...failures, fallbackError],
      "Renderer and its local startup fallback both failed to load.",
    );
  }
  return { status: "fallback", attempts: maxAttempts, failures };
}

function throwIfCancelled(isCancelled) {
  if (!isCancelled()) return;
  const error = new Error("Renderer startup recovery was cancelled.");
  error.code = "renderer_startup_cancelled";
  throw error;
}

export function loadRendererFallbackWithTimeout({
  loadFallback,
  cancelFallback = () => undefined,
  fallbackTimeoutMs = RENDERER_FALLBACK_LOAD_TIMEOUT_MS,
} = {}) {
  if (typeof loadFallback !== "function") {
    throw new TypeError("Renderer fallback loader is required.");
  }
  if (!Number.isSafeInteger(fallbackTimeoutMs) || fallbackTimeoutMs < 1) {
    throw new TypeError("Renderer fallback timeout must be a positive integer.");
  }
  return boundedOperation(loadFallback, fallbackTimeoutMs, cancelFallback);
}

async function boundedOperation(operation, timeoutMs, cancel = () => undefined) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        cancel();
      } catch {
        /* cancellation is best effort; the timeout remains authoritative */
      }
      reject(new Error(`Renderer startup operation timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
