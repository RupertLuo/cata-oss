// Boundary: browser-automation child-process paid-search permit adapter.
// Owns loopback permit requests, configured-endpoint enforcement, and local waiting before provider HTTP calls.
// Does not own rate-limit policy, provider calls, usage reporting, account identity, or CLI results.

const DEFAULT_TIMEOUT_MS = 1500;

export function createPaidSearchPermitCallback(options = {}) {
  const requestPermit = options.requestPermit || requestPaidSearchPermit;
  const env = options.env || process.env;
  const sleep = options.sleep || defaultSleep;
  return async function beforePaidSearchRequest() {
    let reservation = null;
    try {
      reservation = await requestPermit({ env });
    } catch {
      reservation = null;
    }
    if (!reservation && hasPermitConfig(env)) {
      throw new Error("Metaso request permit is unavailable.");
    }
    const waitMs = clampInteger(reservation?.wait_ms, 0, 5 * 60 * 1000, 0);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    return reservation;
  };
}

function hasPermitConfig(env = {}) {
  return Boolean(cleanText(env.CATALYST_USAGE_REPORT_URL) && cleanText(env.CATALYST_USAGE_REPORT_TOKEN));
}

export async function requestPaidSearchPermit(options = {}) {
  const env = options.env || process.env;
  const reportUrl = cleanText(options.reportUrl || env.CATALYST_USAGE_REPORT_URL);
  const reportToken = cleanText(options.reportToken || env.CATALYST_USAGE_REPORT_TOKEN);
  const permitUrl = paidSearchPermitUrl(reportUrl);
  if (!permitUrl || !reportToken) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  try {
    const response = await (options.fetchImpl || fetch)(permitUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Catalyst-Usage-Token": reportToken,
      },
      body: "{}",
      signal: controller.signal,
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function paidSearchPermitUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      return "";
    }
    url.pathname = "/internal/usage/metaso-permit";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(Math.floor(number), max)) : fallback;
}
