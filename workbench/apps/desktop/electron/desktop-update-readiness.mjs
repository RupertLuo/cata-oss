const BACKEND_CATEGORIES = new Set([
  "visibleTurn",
  "meetingCapture",
  "meetingJob",
  "automationRun",
  "transferWork",
  "unknown",
]);
const HOST_CATEGORIES = new Set(["hostFileWriter", "hostToolOperation", "unknown"]);
const MAX_COUNT = 1_000_000;

export async function readDesktopUpdateReadiness({
  currentBootstrap,
  hostWork = [],
  requestDesktopLocalBackend,
}) {
  const bootstrap = currentBootstrap();
  if (!bootstrap?.serviceInstanceId) return unknownReadiness(hostWork);
  const backend = await requestBackendReadiness(
    requestDesktopLocalBackend,
    bootstrap.serviceInstanceId,
  );
  return backend === false ? unknownReadiness(hostWork) : mergeReadiness(backend, hostWork);
}

async function requestBackendReadiness(requestDesktopLocalBackend, serviceInstanceId) {
  try {
    const response = await requestDesktopLocalBackend({
      method: "GET",
      path: "/v1/desktop/update-readiness",
      headers: [["accept", "application/json"]],
    });
    if (!response || response.status < 200 || response.status >= 300) return false;
    const value = JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
    return strictBackendReadiness(value, serviceInstanceId) ?? false;
  } catch {
    // error-policy: expected-failure unreadable update readiness is represented by a false probe
    return false;
  }
}

export function mergeReadiness(backend, hostWork) {
  const counts = new Map();
  for (const entry of backend.categories) addCount(counts, entry, BACKEND_CATEGORIES);
  for (const entry of hostWork) addCount(counts, entry, HOST_CATEGORIES);
  return {
    schemaVersion: 1,
    complete: backend.complete === true,
    categories: [...counts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([category, count]) => ({ category, count })),
  };
}

function strictBackendReadiness(value, serviceInstanceId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "categories,complete,schemaVersion,serviceInstanceId"
    || value.schemaVersion !== 1
    || value.serviceInstanceId !== serviceInstanceId
    || typeof value.complete !== "boolean"
    || !Array.isArray(value.categories)
    || value.categories.length > BACKEND_CATEGORIES.size) return null;
  const categories = [];
  const seen = new Set();
  for (const entry of value.categories) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).sort().join(",") !== "category,count"
      || !BACKEND_CATEGORIES.has(entry.category)
      || seen.has(entry.category)
      || !Number.isSafeInteger(entry.count)
      || entry.count <= 0
      || entry.count > MAX_COUNT) return null;
    seen.add(entry.category);
    categories.push({ category: entry.category, count: entry.count });
  }
  return { complete: value.complete, categories };
}

function addCount(counts, entry, allowed) {
  if (!entry || !allowed.has(entry.category)
    || !Number.isSafeInteger(entry.count) || entry.count <= 0) return;
  counts.set(
    entry.category,
    Math.min(MAX_COUNT, (counts.get(entry.category) ?? 0) + entry.count),
  );
}

function unknownReadiness(hostWork) {
  return mergeReadiness({
    complete: false,
    categories: [{ category: "unknown", count: 1 }],
  }, hostWork);
}
