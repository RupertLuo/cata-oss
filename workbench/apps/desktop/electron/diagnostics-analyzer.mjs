import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";

export const ANALYZER_EXIT = Object.freeze({ complete: 0, partial: 2, insufficient: 3 });
export const ANALYSIS_SCHEMA_VERSION = 2;
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

const INCOMPLETE_MARKER = ".catalyst-publication.incomplete";
const COMPLETE_MARKER = ".catalyst-publication.complete";
const MAX_COUNTER = 0x7fff_ffff;
const MAX_TIMESTAMP_MS = 10_000_000_000_000;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const SAFE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{7,63})$/u;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;
const SAFE_OPERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/u;
const SAFE_RAW_CODE = /^(?:[A-Za-z0-9_]{1,64}|-[0-9]{1,10})$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DYNAMIC_ERROR_KEYS = new Set(["message", "action", "rawMessage", "rawAction"]);
const EVENT_KEYS = new Set([
  "schemaVersion", "recordedAtMs", "diagnosticSessionId", "processRole", "processInstanceId",
  "navigationGeneration", "navigationId", "serviceGeneration", "serviceInstanceId", "operationId",
  "runtimeRequestId", "layer", "kind", "name", "outcome", "durationMs", "count", "code",
]);
const MANIFEST_KEYS = new Set([
  "bundleSchemaVersion", "eventSchemaVersion", "createdAtMs", "environment", "eventTimeRange",
  "eventCount", "corruptRecordCount", "futureSchemaRecordCount", "missingGenerations", "truncated",
  "limits", "evidenceLoss", "errorRecordSchemaVersion", "errorRecordCount",
  "corruptErrorRecordCount", "missingErrorGenerations", "errorLogTruncated",
]);
const ENVIRONMENT_KEYS = new Set([
  "appVersion", "platform", "arch", "build", "buildCommit", "observabilityMode", "localBackendVersion",
  "agentRuntimeVersion", "protocolVersion",
]);
const LOSS_KEYS = new Set(["accepted", "forwarded", "persisted", "dropped", "rejected", "completeness"]);
const LOSS_QUEUE_IDS = new Set([
  "electron.preStoreObservability", "electron.observabilityStore", "electron.errorLog",
  "electron.preconfiguredErrors", "electron.backendEarlyDelivery", "electron.operationContexts",
  "localBackend.runtimeObserver", "localBackend.runtimeRelay", "localBackend.stdioDiagnostic",
  "localBackend.runtimeSequence",
]);
const EVENT_NAMES = new Set([
  "electronReady", "vendorCheck", "localBackendSpawn", "localBackendProcess", "localBackendTransport",
  "rendererNavigation", "rendererLoad", "rendererCrash", "rendererUnresponsive", "updateRecovery",
  "updateReadiness", "updateConfirmation", "updateFreeze", "updateDrain", "updateShutdown", "shutdown",
  "preparingData", "agentRuntimeProcess", "agentRuntimeHandshake", "accountAuthority", "settings",
  "meetingRecovery", "productModules", "transferRecovery", "automations", "localBackendReady",
  "rendererBootstrap", "snapshotHydrate", "activeThreadHydrate", "eventReplay", "businessReady", "resync",
  "ipcRequest", "localApiRequest", "agentRuntimeRequest", "authorityState", "localApiBootstrap",
  "localApiSnapshot", "localApiEvents", "localApiAccountRead", "localApiAccountMutation",
  "localApiConversationRead", "localApiConversationMutation", "localApiWorkspaceRead",
  "localApiWorkspaceMutation", "localApiSettingsRead", "localApiSettingsMutation", "localApiMeetingRead",
  "localApiMeetingMutation", "localApiAutomationRead", "localApiAutomationMutation",
  "localApiSelectedChannelRead", "localApiSelectedChannelMutation", "localApiTransferStationRead",
  "localApiTransferStationMutation", "localApiResearchRead", "localApiResearchMutation",
  "localApiIntegrationRead", "localApiIntegrationMutation", "localApiProviderRead",
  "localApiProviderMutation", "localApiRuntimeRead", "localApiRuntimeMutation", "localApiOther",
  "authoritySignedOut", "authorityInviteRequired", "authorityActive", "authorityExpired", "authorityRevoked",
  "authoritySwitching", "runtimeStarting", "runtimeReady", "runtimeDegraded", "runtimeFatal",
  "startupCompleted", "securitySetup", "rendererLongTask", "electronEventLoopLag", "electronCpuTime",
  "electronRssMiB", "electronHeapUsedMiB", "rendererCpuPercent", "rendererRssMiB",
  "utilityCpuPercent", "utilityRssMiB", "agentRuntimeAccountRead", "agentRuntimeAccountMutation",
  "agentRuntimeProviderRead", "agentRuntimeCredentialRead", "agentRuntimeCredentialMutation",
  "agentRuntimeConversationRead", "agentRuntimeConversationMutation", "agentRuntimeWorkspaceRead",
  "agentRuntimeWorkspaceMutation", "agentRuntimeIntegrationRead", "agentRuntimeIntegrationMutation",
  "agentRuntimeUsageMutation", "waitDetached", "lateResultDiscarded", "publicationSuppressed",
  "handlerTaskAborted", "cancelRequested", "operationCancelled", "processTreeForceStopped",
  "staleGenerationDiscarded",
]);
const OUTCOMES = new Set([
  "started", "succeeded", "failed", "timeout", "stale", "account_changed", "resync", "degraded",
  "recovered", "cancelled",
]);
const CODES = new Set([
  "unexpected_failure", "unavailable", "invalid_state", "invalid_frame", "timeout", "stale_navigation",
  "stale_service", "account_changed", "resync_required", "spawn_failed", "handshake_failed",
  "authority_unavailable", "renderer_gone", "load_failed", "update_recovery_failed", "transport_closed",
  "transport_faulted", "transport_unwritable", "not_ready", "overloaded", "rejected", "internal_error",
  "cancelled", "caller_detached", "protocol_invalid", "remote_failure", "invalid_request", "unauthorized", "forbidden",
  "not_found", "conflict", "idle", "blocked", "operation_failed", "install_handoff_failed", "install_handoff_unknown", "visible_turn",
  "meeting_capture", "meeting_job", "automation_run", "transfer_work", "host_file_writer",
  "host_tool_operation", "unknown", "wait_detached", "late_result_discarded", "publication_suppressed",
  "handler_task_aborted", "cancel_requested", "operation_cancelled", "process_tree_force_stopped",
  "stale_generation_discarded",
]);
const LIFECYCLE_TUPLES = new Map([
  ["waitDetached", ["succeeded", "wait_detached"]],
  ["lateResultDiscarded", ["succeeded", "late_result_discarded"]],
  ["publicationSuppressed", ["succeeded", "publication_suppressed"]],
  ["handlerTaskAborted", ["succeeded", "handler_task_aborted"]],
  ["cancelRequested", ["succeeded", "cancel_requested"]],
  ["operationCancelled", ["cancelled", "operation_cancelled"]],
  ["processTreeForceStopped", ["succeeded", "process_tree_force_stopped"]],
  ["staleGenerationDiscarded", ["stale", "stale_generation_discarded"]],
]);
const LIFECYCLE_CODES = new Set([...LIFECYCLE_TUPLES.values()].map(([, code]) => code));
const RUNTIME_TERMINAL_RESULTS = new Map([
  ["succeeded", new Set([null])],
  ["timeout", new Set(["timeout"])],
  ["failed", new Set([
    "transport_closed", "protocol_invalid", "overloaded", "remote_failure", "unavailable",
    "invalid_request", "unauthorized", "forbidden", "not_found", "conflict", "internal_error",
  ])],
  ["degraded", new Set(["caller_detached"])],
]);
const FINDINGS = Object.freeze({
  bundle_corrupt: ["error", "The diagnostic bundle does not match schema 2."],
  bundle_future_schema: ["error", "The diagnostic bundle uses a newer unsupported schema."],
  corrupt_records: ["warning", "The source reported corrupt diagnostic records."],
  future_records: ["warning", "The source omitted records with a newer schema."],
  source_truncated: ["warning", "The source reported truncated diagnostic evidence."],
  missing_generation: ["warning", "One or more diagnostic generations were unavailable."],
  evidence_loss: ["warning", "The current diagnostic session reported missing or uncertain evidence."],
  runtime_correlation_gap: ["warning", "Runtime request evidence is missing a started or terminal record."],
});

function plainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function safeInteger(value, maximum = MAX_COUNTER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function optionalSafeId(value) {
  return value === null || (typeof value === "string" && SAFE_ID.test(value));
}

function validateJsonShape(value, depth = 0, state = { nodes: 0 }) {
  if (++state.nodes > 250_000 || depth > 32) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => validateJsonShape(item, depth + 1, state));
  if (!plainRecord(value)) return false;
  return Object.entries(value).every(([key, item]) => (
    !FORBIDDEN_KEYS.has(key) && validateJsonShape(item, depth + 1, state)
  ));
}

function validateEnvironment(value) {
  if (!plainRecord(value) || !Object.keys(value).every((key) => ENVIRONMENT_KEYS.has(key))) return false;
  if (!["appVersion", "platform", "arch", "build"].every((key) => Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, candidate]) => {
    if (key === "platform") return ["darwin", "win32", "linux"].includes(candidate);
    if (key === "arch") return ["arm64", "x64"].includes(candidate);
    if (key === "build") return ["development", "packaged"].includes(candidate);
    if (key === "observabilityMode") return ["detailed", "bounded"].includes(candidate);
    return typeof candidate === "string" && SAFE_VERSION.test(candidate);
  });
}

function validateLossSnapshot(value) {
  const valid = plainRecord(value) && exactKeys(value, LOSS_KEYS)
    && ["exact", "lower_bound", "unavailable"].includes(value.completeness)
    && ["accepted", "forwarded", "persisted", "dropped", "rejected"].every((key) => (
      value[key] === null || safeInteger(value[key])
    ));
  return valid && (value.completeness !== "exact"
    || (value.dropped !== null && value.rejected !== null));
}

function validateEvidenceLoss(value) {
  if (!plainRecord(value) || !exactKeys(value, new Set(["schemaVersion", "scope", "priorSessions", "queues"]))) {
    return false;
  }
  if (value.schemaVersion !== 1 || value.scope !== "current_diagnostic_session"
    || value.priorSessions !== "unknown" || !plainRecord(value.queues)) return false;
  const queueIds = Object.keys(value.queues);
  return ["electron.observabilityStore", "electron.errorLog"].every((queueId) => (
    queueIds.includes(queueId)
  )) && Object.entries(value.queues).every(([queueId, snapshot]) => (
    LOSS_QUEUE_IDS.has(queueId) && validateLossSnapshot(snapshot)
  ));
}

function validateEvent(value) {
  if (!plainRecord(value) || !exactKeys(value, EVENT_KEYS)) return false;
  const nullableGeneration = (candidate) => candidate === null || safeInteger(candidate);
  const tuple = LIFECYCLE_TUPLES.get(value.name);
  const lifecycleCodeOwner = value.code !== null && LIFECYCLE_CODES.has(value.code);
  const runtimeName = value.name.startsWith("agentRuntime");
  const runtimeOperation = value.processRole === "agent-runtime-adapter"
    && value.layer === "agent-runtime-adapter" && value.kind === "operation" && runtimeName;
  const runtimeStartupStage = value.processRole === "agent-runtime-adapter"
    && value.layer === "agent-runtime-adapter" && value.kind === "stage"
    && ["agentRuntimeProcess", "agentRuntimeHandshake"].includes(value.name);
  const runtimeIdentity = value.serviceGeneration !== null && value.serviceInstanceId !== null;
  const runtimeResult = value.outcome === "started"
    ? value.durationMs === null && value.code === null
    : value.durationMs !== null && RUNTIME_TERMINAL_RESULTS.get(value.outcome)?.has(value.code) === true;
  return value.schemaVersion === 1
    && safeInteger(value.recordedAtMs, MAX_TIMESTAMP_MS)
    && typeof value.diagnosticSessionId === "string" && SAFE_ID.test(value.diagnosticSessionId)
    && ["electron", "renderer", "local-backend", "agent-runtime-adapter"].includes(value.processRole)
    && typeof value.processInstanceId === "string" && SAFE_ID.test(value.processInstanceId)
    && nullableGeneration(value.navigationGeneration) && optionalSafeId(value.navigationId)
    && nullableGeneration(value.serviceGeneration) && optionalSafeId(value.serviceInstanceId)
    && optionalSafeId(value.operationId)
    && (runtimeOperation && runtimeIdentity
      ? safeInteger(value.runtimeRequestId) && value.runtimeRequestId > 0
      : value.runtimeRequestId === null)
    && ["renderer", "electron", "local-backend", "agent-runtime-adapter"].includes(value.layer)
    && ["lifecycle", "stage", "operation", "state", "metric"].includes(value.kind)
    && EVENT_NAMES.has(value.name) && OUTCOMES.has(value.outcome)
    && (value.durationMs === null || safeInteger(value.durationMs, MAX_DURATION_MS))
    && (value.count === null || safeInteger(value.count))
    && (value.code === null || CODES.has(value.code))
    && (!runtimeName || (runtimeOperation && runtimeIdentity && runtimeResult && value.count === null)
      || (runtimeStartupStage && value.serviceGeneration !== null
        && value.serviceInstanceId === null && value.operationId === null
        && value.runtimeRequestId === null && value.count === null))
    && (value.processRole !== "agent-runtime-adapter" || runtimeName)
    && (value.layer !== "agent-runtime-adapter" || runtimeName)
    && (tuple === undefined
      ? !lifecycleCodeOwner
      : value.kind === "lifecycle" && value.outcome === tuple[0] && value.code === tuple[1]);
}

function validateError(value) {
  const allowed = new Set([
    "timestamp", "level", "source", "operation", "status", "code", "retryable", "diagnostic",
    "errorId", "context",
  ]);
  if (!plainRecord(value) || !Object.keys(value).every((key) => allowed.has(key))) return false;
  if ([...DYNAMIC_ERROR_KEYS].some((key) => Object.hasOwn(value, key))) return false;
  if (typeof value.timestamp !== "string") return false;
  try {
    if (new Date(value.timestamp).toISOString() !== value.timestamp) return false;
  } catch {
    return false;
  }
  if (!["error", "warn"].includes(value.level)
    || !["runtime", "local-core", "core", "local-api", "renderer", "electron", "native"].includes(value.source)
    || typeof value.operation !== "string" || !SAFE_OPERATION.test(value.operation)
    || typeof value.code !== "string" || !SAFE_CODE.test(value.code)) return false;
  if (value.status !== undefined && (!Number.isInteger(value.status) || value.status < 0 || value.status > 599)) {
    return false;
  }
  if (value.retryable !== undefined && typeof value.retryable !== "boolean") return false;
  if (value.errorId !== undefined && (typeof value.errorId !== "string" || !SAFE_ID.test(value.errorId))) {
    return false;
  }
  if (value.context !== undefined) {
    const contextKeys = new Set([
      "diagnosticSessionId", "navigationGeneration", "navigationId", "processInstanceId",
      "serviceGeneration", "serviceInstanceId", "operationId",
    ]);
    if (!plainRecord(value.context) || !exactKeys(value.context, contextKeys)
      || !SAFE_ID.test(value.context.diagnosticSessionId)
      || !SAFE_ID.test(value.context.processInstanceId)
      || !optionalSafeId(value.context.navigationId)
      || !optionalSafeId(value.context.serviceInstanceId)
      || !optionalSafeId(value.context.operationId)
      || !safeInteger(value.context.navigationGeneration)
      || !safeInteger(value.context.serviceGeneration)) return false;
  }
  if (value.diagnostic !== undefined) {
    if (!plainRecord(value.diagnostic) || !exactKeys(value.diagnostic, new Set(["rawCode"]))
      || typeof value.diagnostic.rawCode !== "string" || !SAFE_RAW_CODE.test(value.diagnostic.rawCode)) return false;
  }
  return true;
}

function validateManifest(value, events, errors) {
  if (!plainRecord(value) || !exactKeys(value, MANIFEST_KEYS)) return false;
  const range = value.eventTimeRange;
  const expectedRange = events.length === 0 ? null : {
    startMs: Math.min(...events.map(({ recordedAtMs }) => recordedAtMs)),
    endMs: Math.max(...events.map(({ recordedAtMs }) => recordedAtMs)),
  };
  return value.bundleSchemaVersion === 2 && value.eventSchemaVersion === 1
    && safeInteger(value.createdAtMs, MAX_TIMESTAMP_MS) && validateEnvironment(value.environment)
    && ((range === null && expectedRange === null) || (plainRecord(range)
      && exactKeys(range, new Set(["startMs", "endMs"]))
      && range.startMs === expectedRange?.startMs && range.endMs === expectedRange?.endMs))
    && value.eventCount === events.length && safeInteger(value.corruptRecordCount)
    && safeInteger(value.futureSchemaRecordCount)
    && Array.isArray(value.missingGenerations)
    && value.missingGenerations.every((item) => ["previous", "current"].includes(item))
    && new Set(value.missingGenerations).size === value.missingGenerations.length
    && typeof value.truncated === "boolean" && plainRecord(value.limits)
    && exactKeys(value.limits, new Set(["maxRecordBytes", "maxFileBytes", "maxTotalBytes"]))
    && value.limits.maxRecordBytes === 4 * 1024 && value.limits.maxFileBytes === 2 * 1024 * 1024
    && value.limits.maxTotalBytes === 4 * 1024 * 1024 && validateEvidenceLoss(value.evidenceLoss)
    && value.errorRecordSchemaVersion === 2 && value.errorRecordCount === errors.length
    && safeInteger(value.corruptErrorRecordCount)
    && Array.isArray(value.missingErrorGenerations)
    && value.missingErrorGenerations.every((item) => ["previous", "current", "store"].includes(item))
    && new Set(value.missingErrorGenerations).size === value.missingErrorGenerations.length
    && typeof value.errorLogTruncated === "boolean";
}

function validateBundle(value) {
  if (!plainRecord(value) || !exactKeys(value, new Set(["manifest", "events", "errors"]))) return false;
  if (!Array.isArray(value.events) || !Array.isArray(value.errors)
    || value.events.length > 100_000 || value.errors.length > 100_000) return false;
  return value.events.every(validateEvent) && value.errors.every(validateError)
    && validateManifest(value.manifest, value.events, value.errors);
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!plainRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
}

export function canonicalJson(value) {
  return `${JSON.stringify(canonicalValue(value), null, 2)}\n`;
}

export function escapeMarkdown(value) {
  return String(value)
    .replace(/\r\n?/gu, "\n")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, (character) => (
      `\\u${character.codePointAt(0).toString(16).padStart(4, "0")}`
    ))
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/([\\`*{}\[\]()#+.!_|~-])/gu, "\\$1")
    .replace(/\b(https?|file):/giu, "$1&#58;");
}

async function boundedRegularFileRead(candidate) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
    throw new Error("Bundle path must be absolute.");
  }
  await rejectIncompleteDirectory(path.dirname(candidate));
  const before = await lstat(candidate);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new Error("Bundle must be a single-link regular file.");
  }
  const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_BUNDLE_BYTES
      || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error("Bundle changed or exceeds the input limit.");
    }
    const bytes = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Bundle was truncated while reading.");
      offset += bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0) {
      throw new Error("Bundle grew while reading.");
    }
    const after = await handle.stat();
    if (after.size !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      throw new Error("Bundle changed while reading.");
    }
    await rejectIncompleteDirectory(path.dirname(candidate));
    return bytes;
  } finally {
    await handle.close();
  }
}

async function rejectIncompleteDirectory(directory) {
  try {
    const incomplete = await readMarker(path.join(directory, INCOMPLETE_MARKER));
    const complete = await readMarker(path.join(directory, COMPLETE_MARKER)).catch((error) => (
      error?.code === "ENOENT" || error?.message === "Diagnostic publication marker is invalid."
        ? null
        : Promise.reject(error)
    ));
    if (complete === null || complete !== incomplete) {
      throw new Error("Diagnostic directory publication is incomplete.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function readMarker(candidate) {
  const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size < 1 || metadata.size > 128) {
      throw new Error("Diagnostic publication marker is invalid.");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function reportedLoss(evidenceLoss) {
  return Object.values(evidenceLoss.queues).some((snapshot) => (
    snapshot.completeness !== "exact" || snapshot.dropped > 0 || snapshot.rejected > 0
  ));
}

function classifyValidBundle(bundle) {
  const manifest = bundle.manifest;
  const classifications = [];
  if (manifest.corruptRecordCount > 0 || manifest.corruptErrorRecordCount > 0) {
    classifications.push("corrupt_records");
  }
  if (manifest.futureSchemaRecordCount > 0) classifications.push("future_records");
  if (manifest.truncated || manifest.errorLogTruncated) classifications.push("source_truncated");
  if (manifest.missingGenerations.length > 0 || manifest.missingErrorGenerations.length > 0) {
    classifications.push("missing_generation");
  }
  if (reportedLoss(manifest.evidenceLoss)) classifications.push("evidence_loss");
  const runtime = new Map();
  for (const [eventIndex, event] of bundle.events.entries()) {
    if (event.runtimeRequestId === null) continue;
    const key = `${event.serviceInstanceId}:${event.serviceGeneration}:${event.runtimeRequestId}`;
    const state = runtime.get(key) ?? { started: [], terminal: [] };
    state[event.outcome === "started" ? "started" : "terminal"].push({ event, eventIndex });
    runtime.set(key, state);
  }
  const pairIdentity = (event) => canonicalJson({
    diagnosticSessionId: event.diagnosticSessionId,
    kind: event.kind,
    layer: event.layer,
    name: event.name,
    navigationGeneration: event.navigationGeneration,
    navigationId: event.navigationId,
    operationId: event.operationId,
    processInstanceId: event.processInstanceId,
    processRole: event.processRole,
    runtimeRequestId: event.runtimeRequestId,
    serviceGeneration: event.serviceGeneration,
    serviceInstanceId: event.serviceInstanceId,
  });
  if ([...runtime.values()].some(({ started, terminal }) => (
    started.length !== 1 || terminal.length !== 1
      || started[0].eventIndex >= terminal[0].eventIndex
      || pairIdentity(started[0].event) !== pairIdentity(terminal[0].event)
  ))) {
    classifications.push("runtime_correlation_gap");
  }
  return classifications;
}

function timelineFor(events) {
  const chains = new Map();
  const append = (type, id, eventIndex) => {
    const key = `${type}:${id}`;
    if (!chains.has(key)) chains.set(key, { chainType: type, chainId: id, eventIndexes: [] });
    chains.get(key).eventIndexes.push(eventIndex);
  };
  events.forEach((event, eventIndex) => {
    append("process", event.processInstanceId, eventIndex);
    if (event.operationId !== null) append("operation", event.operationId, eventIndex);
    if (event.navigationGeneration !== null) {
      append("navigation_generation", `${event.navigationId ?? event.processInstanceId}:${event.navigationGeneration}`, eventIndex);
    }
    if (event.serviceGeneration !== null) {
      append("service_generation", `${event.serviceInstanceId ?? event.processInstanceId}:${event.serviceGeneration}`, eventIndex);
    }
    if (event.runtimeRequestId !== null) {
      append(
        "runtime_request",
        `${event.serviceInstanceId}:${event.serviceGeneration}:${event.runtimeRequestId}`,
        eventIndex,
      );
    }
  });
  return {
    orderingModel: "partial_order",
    crossProcessOrdering: "ordering_uncertain",
    earliestObservedAtMs: events.length === 0
      ? null
      : Math.min(...events.map(({ recordedAtMs }) => recordedAtMs)),
    nodes: events.map((event, eventIndex) => ({
      eventIndex,
      recordedAtMs: event.recordedAtMs,
      processRole: event.processRole,
      name: event.name,
      outcome: event.outcome,
      code: event.code,
      runtimeRequestId: event.runtimeRequestId,
    })),
    chains: [...chains.values()].sort((left, right) => {
      const leftKey = `${left.chainType}:${left.chainId}`;
      const rightKey = `${right.chainType}:${right.chainId}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    }),
  };
}

function fixedFindings(classifications) {
  return classifications.map((findingId) => ({
    findingId,
    severity: FINDINGS[findingId][0],
    summary: FINDINGS[findingId][1],
  }));
}

function analyzerBuild(buildProvenance) {
  const buildCommit = buildProvenance?.buildCommit ?? null;
  const protocolVersion = buildProvenance?.protocolVersion ?? null;
  if ((buildCommit !== null && (typeof buildCommit !== "string" || !/^[0-9a-f]{40}$/u.test(buildCommit)))
    || (protocolVersion !== null && (typeof protocolVersion !== "string"
      || !SAFE_VERSION.test(protocolVersion)))) {
    throw new TypeError("Analyzer build provenance is invalid.");
  }
  return {
    name: "catalyst-diagnostics-analyzer",
    version: 1,
    ruleset: "observability-bundle-v2-phase-2-v1",
    buildCommit,
    protocolVersion,
  };
}

function baseAnalysis(classification, completeness, buildProvenance) {
  return {
    analysisSchemaVersion: ANALYSIS_SCHEMA_VERSION,
    analyzerBuild: analyzerBuild(buildProvenance),
    requestedProfile: "bundle-v2-analysis",
    moduleInventory: [{
      moduleId: "observability-bundle-v2",
      schemaVersion: classification === "bundle_future_schema" ? null : 2,
      status: classification === "valid" ? "present" : "unavailable",
    }],
    completeness,
    classification,
    sourceRevisionExamined: [],
    inferenceMode: "artifact_only",
  };
}

function analyzeParsed(value, buildProvenance) {
  if (!validateJsonShape(value)) {
    const classification = "bundle_corrupt";
    return {
      ...baseAnalysis(classification, "insufficient", buildProvenance),
      subjectBuild: null,
      evidence: { classifications: [classification], eventCount: 0, errorCount: 0 },
      timeline: timelineFor([]),
      findings: fixedFindings([classification]),
    };
  }
  const version = plainRecord(value) && plainRecord(value.manifest)
    ? value.manifest.bundleSchemaVersion
    : undefined;
  if (Number.isSafeInteger(version) && version > 2) {
    const classification = "bundle_future_schema";
    return {
      ...baseAnalysis(classification, "insufficient", buildProvenance),
      subjectBuild: null,
      evidence: { classifications: [classification], eventCount: 0, errorCount: 0 },
      timeline: timelineFor([]),
      findings: fixedFindings([classification]),
    };
  }
  if (!validateBundle(value)) {
    const classification = "bundle_corrupt";
    return {
      ...baseAnalysis(classification, "insufficient", buildProvenance),
      subjectBuild: null,
      evidence: { classifications: [classification], eventCount: 0, errorCount: 0 },
      timeline: timelineFor([]),
      findings: fixedFindings([classification]),
    };
  }
  const classifications = classifyValidBundle(value);
  const completeness = classifications.length === 0 ? "complete" : "partial";
  const environment = value.manifest.environment;
  return {
    ...baseAnalysis("valid", completeness, buildProvenance),
    subjectBuild: {
      appVersion: environment.appVersion,
      buildCommit: environment.buildCommit ?? null,
      localBackendVersion: environment.localBackendVersion ?? null,
      agentRuntimeVersion: environment.agentRuntimeVersion ?? null,
      protocolVersion: environment.protocolVersion ?? null,
      platform: environment.platform,
      architecture: environment.arch,
      build: environment.build,
    },
    evidence: {
      classifications,
      eventCount: value.events.length,
      errorCount: value.errors.length,
    },
    timeline: timelineFor(value.events),
    findings: fixedFindings(classifications),
  };
}

// Presentation only: cap distinct leads, keep every source record in the bundle.
function evidenceLeads(records, label, describe) {
  const groups = new Map();
  records.forEach((record, index) => {
    const description = describe(record);
    if (description === null) return;
    const group = groups.get(description);
    if (group) group.count += 1;
    else groups.set(description, { index, count: 1 });
  });
  const shown = [...groups.entries()].slice(0, 5);
  return [
    ...shown.map(([description, { index, count }]) => (
      `- ${escapeMarkdown(description)}; count=${count}; source: ${label}[${index}]`
    )),
    ...(groups.size > shown.length
      ? [`- ${groups.size - shown.length} more ${label} groups omitted here; read the source bundle on demand.`]
      : []),
  ];
}

function summaryMarkdown(analysis, bundle) {
  const subject = analysis.subjectBuild;
  const findings = analysis.findings.length === 0
    ? "- None."
    : analysis.findings.map(({ findingId, severity, summary }) => (
      `- **${escapeMarkdown(severity)}** \`${escapeMarkdown(findingId)}\`: ${escapeMarkdown(summary)}`
    )).join("\n");
  const subjectLines = subject === null
    ? "- Subject build: unavailable"
    : [
        `- App: ${escapeMarkdown(subject.appVersion)}`,
        `- Platform: ${escapeMarkdown(subject.platform)} / ${escapeMarkdown(subject.architecture)}`,
        `- Build: ${escapeMarkdown(subject.build)}`,
      ].join("\n");
  return [
    "# Cata Diagnostics Analysis",
    "",
    "## Evidence",
    `- Completeness: **${escapeMarkdown(analysis.completeness)}**`,
    `- Classification: ${escapeMarkdown(analysis.classification)}`,
    `- Events: ${analysis.evidence.eventCount}`,
    `- Errors: ${analysis.evidence.errorCount}`,
    "- Timeline ordering: partial order; cross-process ordering is uncertain.",
    subjectLines,
    "",
    "## Findings",
    findings,
    "",
    "## Next step",
    analysis.completeness === "insufficient"
      ? "Use a compatible analyzer or collect a new bundle. Do not infer a cause from rejected evidence."
      : analysis.completeness === "partial"
        ? "Inspect the evidence gaps first; collect again after a safe reproduction if possible. Missing evidence does not prove recovery."
        : "Inspect the observed records below and verify the original operation in the application. Complete evidence does not mean the operation succeeded.",
    "",
    "## Observed records (leads, not root-cause findings)",
    ...(analysis.classification === "valid" ? [
      ...evidenceLeads(bundle.events, "events", (event) => (
        ["failed", "timeout", "degraded"].includes(event.outcome)
          ? `${event.processRole} / ${event.name} / ${event.outcome} / ${event.code ?? "unknown"}`
          : null
      )),
      ...evidenceLeads(bundle.errors, "errors", (error) => (
        `${error.source} / ${error.operation} / ${error.code}`
      )),
      "- Indexes are zero-based in the input bundle; counts cover retained records only. At most 5 groups per record type are shown.",
    ] : ["- Unavailable: input validation failed."]),
    "- No observed failure is not proof of a healthy application; the analyzer does not establish a root cause.",
    "",
    "## Read details on demand",
    "- Start with this summary. Read analysis.json for timeline.chains, eventIndexes and evidence classifications.",
    "- Read only the referenced events/errors in the input bundle; correlate by process, service generation and operation/request identity.",
    "- Local exports may also include local-diagnostics-history-v1.json; read a relevant session only, and keep it local.",
    "",
    "## Provenance",
    `- Analysis schema: ${analysis.analysisSchemaVersion}`,
    `- Ruleset: ${escapeMarkdown(analysis.analyzerBuild.ruleset)}`,
    `- Workbench commit: ${escapeMarkdown(analysis.analyzerBuild.buildCommit ?? "unknown")}`,
    `- Protocol version: ${escapeMarkdown(analysis.analyzerBuild.protocolVersion ?? "unknown")}`,
    "- Source revisions examined: none",
    `- Inference mode: ${escapeMarkdown(analysis.inferenceMode)}`,
    "",
  ].join("\n");
}

async function reserveExclusiveFile(candidate) {
  const handle = await open(
    candidate,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const opened = await handle.stat();
    const linked = await lstat(candidate);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size !== 0
      || !linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1
      || !sameIdentity(linked, opened)) {
      throw new Error("Analyzer output file changed while it was reserved.");
    }
    return { candidate, handle, identity: { dev: opened.dev, ino: opened.ino }, expected: null };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function writeReservedFile(reserved, bytes) {
  const expectedBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  reserved.expected = {
    bytes: Buffer.from(expectedBytes),
    length: expectedBytes.length,
    sha256: createHash("sha256").update(expectedBytes).digest("hex"),
  };
  await reserved.handle.writeFile(expectedBytes);
  await reserved.handle.sync();
  await verifyReservedFile(
    reserved,
    "Analyzer output changed during publication.",
    { checkPath: false },
  );
}

async function verifyReservedFile(reserved, message, { checkPath = true } = {}) {
  if (reserved.expected === null) throw new Error(message);
  const { bytes: expectedBytes, length, sha256: expectedDigest } = reserved.expected;
  let openedBefore;
  let linked;
  try {
    [openedBefore, linked] = await Promise.all([
      reserved.handle.stat(),
      checkPath ? lstat(reserved.candidate) : Promise.resolve(null),
    ]);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!openedBefore.isFile() || openedBefore.nlink !== 1 || openedBefore.size !== length
    || !sameIdentity(openedBefore, reserved.identity)
    || (checkPath && (!linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1
      || linked.size !== length || !sameIdentity(linked, reserved.identity)))) {
    throw new Error(message);
  }
  const actualBytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await reserved.handle.read(
      actualBytes,
      offset,
      length - offset,
      offset,
    );
    if (bytesRead === 0) throw new Error(message);
    offset += bytesRead;
  }
  const extra = Buffer.allocUnsafe(1);
  if ((await reserved.handle.read(extra, 0, 1, length)).bytesRead !== 0) throw new Error(message);
  let openedAfter;
  let linkedAfter;
  try {
    [openedAfter, linkedAfter] = await Promise.all([
      reserved.handle.stat(),
      checkPath ? lstat(reserved.candidate) : Promise.resolve(null),
    ]);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!openedAfter.isFile() || openedAfter.nlink !== 1 || openedAfter.size !== length
    || !sameIdentity(openedAfter, reserved.identity)
    || (checkPath && (!linkedAfter.isFile() || linkedAfter.isSymbolicLink()
      || linkedAfter.nlink !== 1 || linkedAfter.size !== length
      || !sameIdentity(linkedAfter, reserved.identity)))
    || !actualBytes.equals(expectedBytes)
    || createHash("sha256").update(actualBytes).digest("hex") !== expectedDigest) {
    throw new Error(message);
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function bindDirectory(candidate) {
  const requested = path.resolve(candidate);
  const canonical = await realpath(requested);
  const handle = await open(
    canonical,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = await handle.stat();
    const named = await lstat(canonical);
    if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
      || !sameIdentity(opened, named)) throw new Error("Output parent must be a stable directory.");
    return {
      canonical,
      handle,
      identity: { dev: opened.dev, ino: opened.ino },
      requested,
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function assertBoundDirectory(bound, { checkRequested = true } = {}) {
  const [opened, named, requestedCanonical] = await Promise.all([
    bound.handle.stat(),
    lstat(bound.canonical),
    checkRequested ? realpath(bound.requested) : Promise.resolve(bound.canonical),
  ]);
  if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
    || requestedCanonical !== bound.canonical
    || !sameIdentity(opened, bound.identity) || !sameIdentity(named, bound.identity)) {
    throw new Error("Output parent changed during publication.");
  }
}

async function assertOwnedDirectory(candidate, identity) {
  const current = await lstat(candidate);
  if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, identity)) {
    throw new Error("Output directory changed during publication.");
  }
}

async function syncDirectory(candidate) {
  if (process.platform === "win32") return;
  const handle = await open(candidate, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function publishOutputDirectory(
  outputPath,
  analysisBytes,
  summaryBytes,
  beforeWrite,
  beforeCompletion,
) {
  if (typeof outputPath !== "string" || !path.isAbsolute(outputPath)) {
    throw new Error("Output path must be absolute.");
  }
  if ((beforeWrite !== null && beforeWrite !== undefined && typeof beforeWrite !== "function")
    || (beforeCompletion !== null && beforeCompletion !== undefined
      && typeof beforeCompletion !== "function")) throw new Error("Output publication hook is invalid.");
  const resolvedOutput = path.resolve(outputPath);
  const parent = await bindDirectory(path.dirname(resolvedOutput));
  const destination = path.join(parent.canonical, path.basename(resolvedOutput));
  let directoryIdentity = null;
  const reservedFiles = new Map();
  try {
    await assertBoundDirectory(parent);
    try {
      await mkdir(destination, { mode: 0o700 });
    } catch (error) {
      if (error?.code === "EEXIST") throw new Error("Output directory already exists.");
      throw error;
    }
    const reserved = await lstat(destination);
    if (!reserved.isDirectory() || reserved.isSymbolicLink()) {
      throw new Error("Output directory reservation is unsafe.");
    }
    directoryIdentity = { dev: reserved.dev, ino: reserved.ino };
    const publicationNonce = randomUUID();
    const files = new Map([
      [INCOMPLETE_MARKER, publicationNonce],
      ["analysis.json", analysisBytes],
      ["summary.md", summaryBytes],
    ]);
    for (const name of [...files.keys(), COMPLETE_MARKER]) {
      await assertBoundDirectory(parent);
      await assertOwnedDirectory(destination, directoryIdentity);
      reservedFiles.set(name, await reserveExclusiveFile(path.join(destination, name)));
    }
    await assertBoundDirectory(parent);
    await assertOwnedDirectory(destination, directoryIdentity);
    for (const [name, reservedFile] of reservedFiles) {
      const current = await lstat(path.join(destination, name));
      if (!current.isFile() || current.isSymbolicLink()
        || !sameIdentity(current, reservedFile.identity)) {
        throw new Error("Analyzer output changed after reservation.");
      }
    }
    await beforeWrite?.({ outputPath: resolvedOutput });
    for (const [name, bytes] of files) {
      await writeReservedFile(reservedFiles.get(name), bytes);
    }
    await syncDirectory(destination);
    await syncDirectory(parent.canonical);
    await beforeCompletion?.({ outputPath: resolvedOutput });
    await assertBoundDirectory(parent);
    await assertOwnedDirectory(destination, directoryIdentity);
    for (const [name, reservedFile] of reservedFiles) {
      const current = await lstat(path.join(destination, name));
      if (!current.isFile() || current.isSymbolicLink()
        || !sameIdentity(current, reservedFile.identity)) {
        throw new Error("Analyzer output changed before completion.");
      }
    }
    for (const [name, reservedFile] of reservedFiles) {
      if (name === COMPLETE_MARKER) continue;
      await verifyReservedFile(reservedFile, `Analyzer output ${name} changed before completion.`);
    }
    await writeReservedFile(reservedFiles.get(COMPLETE_MARKER), publicationNonce);
    await syncDirectory(destination);
    await syncDirectory(parent.canonical);
  } finally {
    await Promise.allSettled([
      ...[...reservedFiles.values()].map(({ handle }) => handle.close()),
      parent.handle.close(),
    ]);
  }
}

export async function analyzeBundle({
  bundlePath,
  outputPath,
  buildProvenance = null,
  beforeOutputWrite = null,
  beforeOutputCompletion = null,
}) {
  const bytes = await boundedRegularFileRead(bundlePath);
  const result = analyzeBundleBytes(bytes, { buildProvenance });
  await publishOutputDirectory(
    outputPath,
    result.analysisBytes,
    result.summaryBytes,
    beforeOutputWrite,
    beforeOutputCompletion,
  );
  return result;
}

export function analyzeBundleBytes(bytes, { buildProvenance = null } = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new TypeError("Bundle bytes are required.");
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BUNDLE_BYTES) {
    throw new TypeError("Bundle bytes exceed the input limit.");
  }
  let analysis;
  let bundle;
  try {
    bundle = JSON.parse(Buffer.from(bytes).toString("utf8"));
    analysis = analyzeParsed(bundle, buildProvenance);
  } catch {
    const classification = "bundle_corrupt";
    analysis = {
      ...baseAnalysis(classification, "insufficient", buildProvenance),
      subjectBuild: null,
      evidence: { classifications: [classification], eventCount: 0, errorCount: 0 },
      timeline: timelineFor([]),
      findings: fixedFindings([classification]),
    };
  }
  const analysisBytes = canonicalJson(analysis);
  const summaryBytes = summaryMarkdown(analysis, bundle);
  return { analysis, analysisBytes, summaryBytes, exitCode: ANALYZER_EXIT[analysis.completeness] };
}

// Clipboard is a bounded support projection, never a substitute for the source bundle.
export function supportClipboardSummary(bytes) {
  const { analysis } = analyzeBundleBytes(bytes);
  if (analysis.classification !== "valid") throw new TypeError("Invalid diagnostic evidence.");
  const bundle = JSON.parse(Buffer.from(bytes).toString("utf8"));
  const subject = analysis.subjectBuild;
  const codes = [...new Set([
    ...bundle.errors.map((error) => error.code),
    ...bundle.events.filter((event) => ["failed", "timeout", "degraded"].includes(event.outcome))
      .map((event) => event.code ?? "unknown"),
  ])];
  return [
    "Cata 诊断摘要（本次运行，非完整诊断文件）",
    `采集时间：${new Date(bundle.manifest.createdAtMs).toISOString()}`,
    `版本：${subject.appVersion}；平台：${subject.platform} / ${subject.architecture}`,
    `证据完整性：${analysis.completeness === "complete" ? "完整" : "部分缺失"}；事件 ${analysis.evidence.eventCount} 条；错误记录 ${analysis.evidence.errorCount} 条`,
    `错误码线索（最多 5 项）：${codes.slice(0, 5).join("、") || "未记录"}${codes.length > 5 ? "（其余省略）" : ""}`,
    "摘要不能确定根因，未记录错误不代表运行正常。深入排查请另行保存诊断文件；详细证据见诊断文件。",
    "请补充：问题发生时间、当时操作、看到的错误提示。",
  ].join("\n");
}
