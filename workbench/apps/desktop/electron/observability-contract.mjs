// Boundary: executable diagnostic taxonomy, artifact compatibility, and evidence loss.

export const DIAGNOSTICS_ARTIFACT_CONTRACT_VERSION = 1;
export const DIAGNOSTICS_BUNDLE_SCHEMA_VERSION = 2;
export const DIAGNOSTICS_EVENT_SCHEMA_VERSION = 1;
export const DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION = 2;
export const LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION = 1;
export const DIAGNOSTICS_COLLECTION_PROFILE = "bundle-v2-analysis";
export const DIAGNOSTICS_COLLECTION_MODULE = "observability-bundle-v2";
export const LOCAL_DIAGNOSTICS_HISTORY_MODULE = "local-diagnostics-history-v1";
export const DIAGNOSTICS_MODULE_STATES = Object.freeze([
  "present",
  "unavailable",
  "not_applicable",
  "not_requested",
]);
export const DIAGNOSTICS_LOSS_STATES = Object.freeze(["none", "reported", "unknown"]);
export const DIAGNOSTICS_LOSS_QUEUE_IDS = Object.freeze([
  "electron.preStoreObservability",
  "electron.observabilityStore",
  "electron.errorLog",
  "electron.preconfiguredErrors",
  "electron.backendEarlyDelivery",
  "electron.operationContexts",
  "localBackend.runtimeObserver",
  "localBackend.runtimeRelay",
  "localBackend.stdioDiagnostic",
  "localBackend.runtimeSequence",
]);

const COLLECTION_KEYS = new Set([
  "artifactType",
  "authority",
  "collectionId",
  "createdAtMs",
  "modules",
  "requestedProfile",
  "schemaVersion",
  "subjectBuild",
  "window",
]);
const AUTHORITY_KEYS = new Set(["confirmedBy", "owner", "scope"]);
const SUBJECT_BUILD_KEYS = new Set([
  "agentRuntimeVersion",
  "appVersion",
  "buildCommit",
  "localBackendVersion",
  "protocolVersion",
]);
const WINDOW_KEYS = new Set(["endMs", "startMs"]);
const MODULE_KEYS = new Set([
  "bytes",
  "loss",
  "moduleId",
  "schemaVersion",
  "sha256",
  "status",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SAFE_COMPONENT_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SUPPORT_ERROR_DYNAMIC_KEYS = new Set(["action", "message"]);
const SUPPORT_ERROR_KEYS = new Set([
  "code",
  "diagnostic",
  "level",
  "operation",
  "retryable",
  "source",
  "status",
  "timestamp",
  "errorId",
  "context",
]);
const LOCAL_HISTORY_KEYS = new Set([
  "createdAtMs",
  "errorRecordSchemaVersion",
  "errors",
  "eventSchemaVersion",
  "events",
  "generations",
  "historicalBuildCompleteness",
  "historicalQueueCompleteness",
  "historySchemaVersion",
  "integrity",
  "scope",
]);
const LOCAL_HISTORY_GENERATION_KEYS = new Set([
  "error",
  "event",
  "missingError",
  "missingEvent",
]);
const LOCAL_HISTORY_INTEGRITY_KEYS = new Set([
  "corruptErrorRecordCount",
  "corruptEventRecordCount",
  "errorLogTruncated",
  "eventLogTruncated",
  "futureEventSchemaRecordCount",
]);

function plainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function nullableVersion(value) {
  return value === null || (typeof value === "string" && SAFE_VERSION.test(value));
}

function safeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validModule(module) {
  if (!plainRecord(module) || !hasExactKeys(module, MODULE_KEYS)) return false;
  if (typeof module.moduleId !== "string" || !SAFE_COMPONENT_ID.test(module.moduleId)) return false;
  if (!DIAGNOSTICS_MODULE_STATES.includes(module.status)
    || !DIAGNOSTICS_LOSS_STATES.includes(module.loss)) return false;
  if (module.status === "present") {
    return Number.isSafeInteger(module.schemaVersion)
      && module.schemaVersion > 0
      && typeof module.sha256 === "string"
      && SHA256.test(module.sha256)
      && safeInteger(module.bytes);
  }
  return module.schemaVersion === null && module.sha256 === null && module.bytes === null;
}

export function validateDiagnosticsCollectionManifest(value) {
  try {
    if (!plainRecord(value) || !hasExactKeys(value, COLLECTION_KEYS)) return false;
    if (value.schemaVersion !== DIAGNOSTICS_ARTIFACT_CONTRACT_VERSION
      || value.artifactType !== "diagnostics-collection"
      || typeof value.collectionId !== "string"
      || !UUID.test(value.collectionId)
      || !safeInteger(value.createdAtMs)
      || value.requestedProfile !== DIAGNOSTICS_COLLECTION_PROFILE) return false;
    if (!plainRecord(value.authority)
      || !hasExactKeys(value.authority, AUTHORITY_KEYS)
      || value.authority.owner !== "electron-main"
      || value.authority.scope !== "machine"
      || value.authority.confirmedBy !== "os-operator") return false;
    if (!plainRecord(value.window)
      || !hasExactKeys(value.window, WINDOW_KEYS)
      || !safeInteger(value.window.startMs)
      || !safeInteger(value.window.endMs)
      || value.window.startMs > value.window.endMs) return false;
    if (!plainRecord(value.subjectBuild)
      || !hasExactKeys(value.subjectBuild, SUBJECT_BUILD_KEYS)
      || !Object.values(value.subjectBuild).every(nullableVersion)) return false;
    if (!Array.isArray(value.modules)
      || value.modules.length === 0
      || !value.modules.every(validModule)) return false;
    const moduleIds = value.modules.map(({ moduleId }) => moduleId);
    return new Set(moduleIds).size === moduleIds.length
      && moduleIds.includes(DIAGNOSTICS_COLLECTION_MODULE);
  } catch {
    return false;
  }
}

export function diagnosticsCollectionCompleteness(manifest) {
  if (!validateDiagnosticsCollectionManifest(manifest)) return "insufficient";
  const required = manifest.modules.find(({ moduleId }) => (
    moduleId === DIAGNOSTICS_COLLECTION_MODULE
  ));
  if (required.status !== "present") return "insufficient";
  return required.loss === "none" ? "complete" : "partial";
}

export function projectSupportErrorRecord(record) {
  if (!plainRecord(record)) throw new TypeError("Invalid diagnostic error record.");
  const projected = {};
  for (const [key, value] of Object.entries(record)) {
    if (SUPPORT_ERROR_DYNAMIC_KEYS.has(key)) continue;
    if (!SUPPORT_ERROR_KEYS.has(key)) continue;
    if (key === "diagnostic") {
      if (!plainRecord(value)) throw new TypeError("Invalid diagnostic error details.");
      continue;
    }
    projected[key] = value;
  }
  return projected;
}

export function validateLocalDiagnosticsHistory(value, {
  validateError,
  validateEvent,
} = {}) {
  try {
    if (typeof validateError !== "function" || typeof validateEvent !== "function"
      || !plainRecord(value) || !hasExactKeys(value, LOCAL_HISTORY_KEYS)
      || value.historySchemaVersion !== LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION
      || value.scope !== "retained_local_generations"
      || !safeInteger(value.createdAtMs)
      || value.eventSchemaVersion !== DIAGNOSTICS_EVENT_SCHEMA_VERSION
      || value.errorRecordSchemaVersion !== DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION
      || value.historicalBuildCompleteness !== "unknown"
      || value.historicalQueueCompleteness !== "unknown"
      || !Array.isArray(value.events)
      || !value.events.every(validateEvent)
      || !Array.isArray(value.errors)
      || !value.errors.every(validateError)) return false;
    if (!plainRecord(value.generations)
      || !hasExactKeys(value.generations, LOCAL_HISTORY_GENERATION_KEYS)
      || JSON.stringify(value.generations.event) !== JSON.stringify(["previous", "current"])
      || JSON.stringify(value.generations.error) !== JSON.stringify(["previous", "current"])
      || !Array.isArray(value.generations.missingEvent)
      || value.generations.missingEvent.some((name) => !["previous", "current"].includes(name))
      || new Set(value.generations.missingEvent).size !== value.generations.missingEvent.length
      || !Array.isArray(value.generations.missingError)
      || value.generations.missingError.some((name) => !["previous", "current", "store"].includes(name))
      || new Set(value.generations.missingError).size !== value.generations.missingError.length) return false;
    return plainRecord(value.integrity)
      && hasExactKeys(value.integrity, LOCAL_HISTORY_INTEGRITY_KEYS)
      && safeInteger(value.integrity.corruptEventRecordCount)
      && safeInteger(value.integrity.futureEventSchemaRecordCount)
      && safeInteger(value.integrity.corruptErrorRecordCount)
      && typeof value.integrity.eventLogTruncated === "boolean"
      && typeof value.integrity.errorLogTruncated === "boolean";
  } catch {
    return false;
  }
}

function canonicalJsonValue(value, seen) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") throw new TypeError("Value is not canonical JSON.");
  if (seen.has(value)) throw new TypeError("Canonical JSON cannot contain cycles.");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item, seen));
    if (!plainRecord(value)) throw new TypeError("Value is not a plain JSON object.");
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new TypeError("Unsafe JSON key.");
      result[key] = canonicalJsonValue(value[key], seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function canonicalDiagnosticsJson(value) {
  return `${JSON.stringify(canonicalJsonValue(value, new Set()), null, 2)}\n`;
}

export function escapeUntrustedDiagnosticMarkdown(value) {
  if (typeof value !== "string") throw new TypeError("Diagnostic text must be a string.");
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, (character) => (
      `\\u${character.codePointAt(0).toString(16).padStart(4, "0")}`
    ))
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/([\\`*{}\[\]()#+.!_|~-])/gu, "\\$1")
    .replace(/\b(https?|file):/giu, "$1&#58;");
}

export const LIFECYCLE_TERMINALS = Object.freeze({
  waitDetached: Object.freeze({ name: "waitDetached", outcome: "succeeded", code: "wait_detached" }),
  lateResultDiscarded: Object.freeze({
    name: "lateResultDiscarded", outcome: "succeeded", code: "late_result_discarded",
  }),
  publicationSuppressed: Object.freeze({
    name: "publicationSuppressed", outcome: "succeeded", code: "publication_suppressed",
  }),
  handlerTaskAborted: Object.freeze({
    name: "handlerTaskAborted", outcome: "succeeded", code: "handler_task_aborted",
  }),
  cancelRequested: Object.freeze({
    name: "cancelRequested", outcome: "succeeded", code: "cancel_requested",
  }),
  operationCancelled: Object.freeze({
    name: "operationCancelled", outcome: "cancelled", code: "operation_cancelled",
  }),
  processTreeForceStopped: Object.freeze({
    name: "processTreeForceStopped", outcome: "succeeded", code: "process_tree_force_stopped",
  }),
  staleGenerationDiscarded: Object.freeze({
    name: "staleGenerationDiscarded", outcome: "stale", code: "stale_generation_discarded",
  }),
});

export const LIFECYCLE_EVENT_NAMES = Object.freeze(
  Object.values(LIFECYCLE_TERMINALS).map(({ name }) => name),
);
export const LIFECYCLE_EVENT_CODES = Object.freeze(
  Object.values(LIFECYCLE_TERMINALS).map(({ code }) => code),
);

const MAX_COUNTER = 0x7fff_ffff;
const COMPLETENESS = new Set(["exact", "lower_bound", "unavailable"]);

export function createEvidenceLossCounter({
  forwarded = true,
  persisted = false,
} = {}) {
  const state = {
    accepted: 0,
    forwarded: forwarded ? 0 : null,
    persisted: persisted ? 0 : null,
    dropped: 0,
    rejected: 0,
  };
  const increment = (field, count = 1) => {
    if (state[field] === null || !Number.isSafeInteger(count) || count < 0) return false;
    state[field] = Math.min(MAX_COUNTER, state[field] + count);
    return true;
  };
  return Object.freeze({
    accept: (count = 1) => increment("accepted", count),
    drop: (count = 1) => increment("dropped", count),
    forward: (count = 1) => increment("forwarded", count),
    persist: (count = 1) => increment("persisted", count),
    reject: (count = 1) => increment("rejected", count),
    snapshot(completeness = "exact") {
      if (!COMPLETENESS.has(completeness)) throw new TypeError("Invalid loss completeness.");
      return Object.freeze({ ...state, completeness });
    },
  });
}

export function lifecycleTerminal(name) {
  return LIFECYCLE_TERMINALS[name] ?? null;
}

export function matchesLifecycleTerminalTuple({ kind, name, outcome, code }) {
  const tuples = Object.values(LIFECYCLE_TERMINALS);
  const byName = tuples.find((candidate) => candidate.name === name);
  const byCode = tuples.find((candidate) => candidate.code === code);
  if (byName === undefined && byCode === undefined) return true;
  return byName !== undefined
    && byName === byCode
    && kind === "lifecycle"
    && outcome === byName.outcome;
}
