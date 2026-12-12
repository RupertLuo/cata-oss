export const PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE = 32;

const DEFAULT_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000]);

export async function retryProductionRuntimeStage({
  execute,
  resetOutput,
  wait = delay,
  onRetry = () => {},
  delaysMs = DEFAULT_DELAYS_MS,
}) {
  if (typeof execute !== "function" || typeof resetOutput !== "function") {
    throw new TypeError("Production Runtime staging retry requires execute and resetOutput callbacks.");
  }
  if (!Array.isArray(delaysMs) || delaysMs.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError("Production Runtime staging retry delays must be non-negative integers.");
  }

  for (let attempt = 1; ; attempt += 1) {
    const result = await execute();
    if (result?.status !== PRODUCTION_STAGE_DOWNLOAD_EXIT_CODE || attempt > delaysMs.length) {
      return result;
    }

    const delayMs = delaysMs[attempt - 1];
    await resetOutput();
    onRetry({ attempt, nextAttempt: attempt + 1, delayMs });
    await wait(delayMs);
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
