const DEFAULT_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000]);
const TRANSIENT_GITHUB_FAILURE = /(?:\bEOF\b|timed?\s*out|timeout|connection (?:reset|closed|refused)|temporary failure|TLS handshake|stream error|HTTP (?:408|429|5\d\d)|status (?:408|429|5\d\d))/iu;

export function isTransientGitHubFailure(result) {
  if (result?.status === 0) return false;
  return TRANSIENT_GITHUB_FAILURE.test(`${result?.stderr ?? ""}\n${result?.stdout ?? ""}`);
}

export async function retryGitHubCommand({
  execute,
  wait = delay,
  onRetry = () => {},
  delaysMs = DEFAULT_DELAYS_MS,
}) {
  if (typeof execute !== "function") {
    throw new TypeError("GitHub command retry requires an execute callback.");
  }
  if (!Array.isArray(delaysMs) || delaysMs.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError("GitHub command retry delays must be non-negative integers.");
  }

  for (let attempt = 1; ; attempt += 1) {
    const result = execute();
    if (!isTransientGitHubFailure(result) || attempt > delaysMs.length) return result;
    const delayMs = delaysMs[attempt - 1];
    onRetry({ attempt, nextAttempt: attempt + 1, delayMs, result });
    await wait(delayMs);
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
