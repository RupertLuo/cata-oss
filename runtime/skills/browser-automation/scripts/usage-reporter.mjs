// Boundary: browser-automation child-process usage reporting adapter.
// Owns privacy-safe observation fingerprints and best-effort loopback delivery to the parent local service.
// Does not own provider calls, account identity, queue persistence, cloud upload, pricing, policy, or CLI exit behavior.

import { createHash, randomUUID } from "node:crypto";

const DEFAULT_TIMEOUT_MS = 1000;

export function createUsageObservationCallback(subject, options = {}) {
  const {
    reportUsage = reportUsageObservation,
    env = process.env,
    createId = randomUUID,
  } = options;
  const queryFingerprint = fingerprintUsageSubject(subject);
  const clientEventId = createId();
  let attemptIndex = 0;

  return function observeUsage(observation = {}) {
    const payload = {
      provider: cleanText(observation.provider),
      operation: cleanText(observation.operation),
      status: cleanText(observation.status),
      result_count: observation.result_count,
      search_units: observation.search_units ?? 1,
      http_status: observation.http_status,
      error_type: cleanText(observation.error_type),
      occurred_at: new Date().toISOString(),
      query_fingerprint: queryFingerprint,
      client_event_id: clientEventId,
      attempt_index: attemptIndex,
    };
    attemptIndex += 1;
    try {
      return Promise.resolve(reportUsage(payload, { env })).catch(() => false);
    } catch {
      return false;
    }
  };
}

export async function reportUsageObservation(observation = {}, options = {}) {
  const env = options.env || process.env;
  const reportUrl = cleanText(options.reportUrl || env.CATALYST_USAGE_REPORT_URL);
  const reportToken = cleanText(options.reportToken || env.CATALYST_USAGE_REPORT_TOKEN);
  if (!reportUrl || !reportToken || !isLoopbackReportUrl(reportUrl)) return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  try {
    const response = await (options.fetchImpl || fetch)(reportUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Catalyst-Usage-Token": reportToken,
      },
      body: JSON.stringify(observation),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export function fingerprintUsageSubject(value) {
  const normalized = String(value || "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

function isLoopbackReportUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:"
      && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function cleanText(value) {
  return String(value ?? "").trim();
}
