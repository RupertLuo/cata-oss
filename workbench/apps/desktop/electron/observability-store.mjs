// Boundary: Electron Main-only structured observability storage and privacy-safe export.

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import {
  reportDiagnosticSinkFailure,
  validatePersistedDiagnosticRecord,
} from "./error-log.mjs";
import {
  DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
  DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION,
  DIAGNOSTICS_EVENT_SCHEMA_VERSION,
  DIAGNOSTICS_LOSS_QUEUE_IDS,
  LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
  LIFECYCLE_EVENT_CODES,
  LIFECYCLE_EVENT_NAMES,
  matchesLifecycleTerminalTuple,
  projectSupportErrorRecord,
} from "./observability-contract.mjs";

export const OBSERVABILITY_SCHEMA_VERSION = 1;
export const OBSERVABILITY_RECORD_MAX_BYTES = 4 * 1024;
export const OBSERVABILITY_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const OBSERVABILITY_TOTAL_MAX_BYTES = OBSERVABILITY_FILE_MAX_BYTES * 2;
export const OBSERVABILITY_QUEUE_CAPACITY = 256;
export const OBSERVABILITY_RELATIVE_DIRECTORY = path.join(
  "diagnostics",
  "observability-v1",
);
export const DIAGNOSTICS_BUNDLE_MAX_BYTES = 16 * 1024 * 1024;
const COLLECTION_MODES = new Set(["support", "local"]);

const STORE_KIND = "catalyst-observability-store";
const MANIFEST_FILE = "store-manifest.json";
const MANIFEST_STAGING_FILE = ".store-manifest.staging";
const CURRENT_FILE = "events.ndjson";
const PREVIOUS_FILE = "events.previous.ndjson";
const MAX_GENERATION = 0x7fff_ffff;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TIMESTAMP_MS = 10_000_000_000_000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SAFE_RANDOM_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;

const EVENT_KEYS = new Set([
  "schemaVersion",
  "recordedAtMs",
  "diagnosticSessionId",
  "processRole",
  "processInstanceId",
  "navigationGeneration",
  "navigationId",
  "serviceGeneration",
  "serviceInstanceId",
  "operationId",
  "runtimeRequestId",
  "layer",
  "kind",
  "name",
  "outcome",
  "durationMs",
  "count",
  "code",
]);

const PROCESS_ROLES = new Set([
  "electron",
  "renderer",
  "local-backend",
  "agent-runtime-adapter",
]);
const LAYERS = new Set([
  "renderer",
  "electron",
  "local-backend",
  "agent-runtime-adapter",
]);
const KINDS = new Set(["lifecycle", "stage", "operation", "state", "metric"]);
export const OBSERVABILITY_EVENT_NAMES = Object.freeze([
  "dataRootPreflight",
  "electronReady",
  "startupFailure",
  "vendorCheck",
  "localBackendSpawn",
  "localBackendProcess",
  "localBackendTransport",
  "rendererNavigation",
  "rendererLoad",
  "rendererCrash",
  "rendererUnresponsive",
  "updateRecovery",
  "updateReadiness",
  "updateConfirmation",
  "updateFreeze",
  "updateDrain",
  "updateShutdown",
  "shutdown",
  "preparingData",
  "agentRuntimeProcess",
  "agentRuntimeHandshake",
  "accountAuthority",
  "settings",
  "meetingRecovery",
  "productModules",
  "transferRecovery",
  "automations",
  "localBackendReady",
  "rendererBootstrap",
  "snapshotHydrate",
  "activeThreadHydrate",
  "eventReplay",
  "businessReady",
  "resync",
  "ipcRequest",
  "localApiRequest",
  "agentRuntimeRequest",
  "authorityState",
  "localApiBootstrap",
  "localApiSnapshot",
  "localApiEvents",
  "localApiAccountRead",
  "localApiAccountMutation",
  "localApiConversationRead",
  "localApiConversationMutation",
  "localApiWorkspaceRead",
  "localApiWorkspaceMutation",
  "localApiSettingsRead",
  "localApiSettingsMutation",
  "localApiMeetingRead",
  "localApiMeetingMutation",
  "localApiAutomationRead",
  "localApiAutomationMutation",
  "localApiSelectedChannelRead",
  "localApiSelectedChannelMutation",
  "localApiTransferStationRead",
  "localApiTransferStationMutation",
  "localApiResearchRead",
  "localApiResearchMutation",
  "localApiIntegrationRead",
  "localApiIntegrationMutation",
  "localApiProviderRead",
  "localApiProviderMutation",
  "localApiRuntimeRead",
  "localApiRuntimeMutation",
  "localApiOther",
  "authoritySignedOut",
  "authorityInviteRequired",
  "authorityActive",
  "authorityExpired",
  "authorityRevoked",
  "authoritySwitching",
  "runtimeStarting",
  "runtimeReady",
  "runtimeDegraded",
  "runtimeFatal",
  "startupCompleted",
  "securitySetup",
  "rendererLongTask",
  "electronEventLoopLag",
  "electronCpuTime",
  "electronRssMiB",
  "electronHeapUsedMiB",
  "rendererCpuPercent",
  "rendererRssMiB",
  "utilityCpuPercent",
  "utilityRssMiB",
  "agentRuntimeAccountRead",
  "agentRuntimeAccountMutation",
  "agentRuntimeProviderRead",
  "agentRuntimeCredentialRead",
  "agentRuntimeCredentialMutation",
  "agentRuntimeConversationRead",
  "agentRuntimeConversationMutation",
  "agentRuntimeWorkspaceRead",
  "agentRuntimeWorkspaceMutation",
  "agentRuntimeIntegrationRead",
  "agentRuntimeIntegrationMutation",
  "agentRuntimeUsageMutation",
  ...LIFECYCLE_EVENT_NAMES,
]);
const EVENT_NAMES = new Set(OBSERVABILITY_EVENT_NAMES);
const OUTCOMES = new Set([
  "started",
  "succeeded",
  "failed",
  "timeout",
  "stale",
  "account_changed",
  "resync",
  "degraded",
  "recovered",
  "cancelled",
]);
export const OBSERVABILITY_CODES = Object.freeze([
  "disk_space_low",
  "unexpected_failure",
  "unavailable",
  "invalid_state",
  "invalid_frame",
  "timeout",
  "stale_navigation",
  "stale_service",
  "account_changed",
  "resync_required",
  "spawn_failed",
  "handshake_failed",
  "authority_unavailable",
  "renderer_gone",
  "load_failed",
  "update_recovery_failed",
  "transport_closed",
  "transport_faulted",
  "transport_unwritable",
  "not_ready",
  "overloaded",
  "rejected",
  "internal_error",
  "cancelled",
  "caller_detached",
  "protocol_invalid",
  "remote_failure",
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "idle",
  "blocked",
  "operation_failed",
  "install_handoff_failed",
  "install_handoff_unknown",
  "visible_turn",
  "meeting_capture",
  "meeting_job",
  "automation_run",
  "transfer_work",
  "host_file_writer",
  "host_tool_operation",
  "unknown",
  ...LIFECYCLE_EVENT_CODES,
]);
const CODES = new Set(OBSERVABILITY_CODES);
const ENVIRONMENT_KEYS = new Set([
  "appVersion",
  "platform",
  "arch",
  "build",
  "buildCommit",
  "observabilityMode",
  "localBackendVersion",
  "agentRuntimeVersion",
  "protocolVersion",
]);
const LOSS_QUEUE_IDS = new Set(DIAGNOSTICS_LOSS_QUEUE_IDS);
const LOSS_VALUE_KEYS = new Set([
  "accepted",
  "forwarded",
  "persisted",
  "dropped",
  "rejected",
  "completeness",
]);

function plainRecord(value) {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    reportDiagnosticSinkFailure("observability.record.introspection");
    return false;
  }
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value);
  return (
    keys.length === expected.size && keys.every((key) => expected.has(key))
  );
}

function safeInteger(value, maximum) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function safeIdentity(value, nullable = false) {
  if (nullable && value === null) return true;
  return (
    typeof value === "string"
    && (UUID.test(value) || SAFE_RANDOM_TOKEN.test(value))
  );
}

function nullableGeneration(value) {
  return value === null || safeInteger(value, MAX_GENERATION);
}

function nullableDuration(value) {
  return value === null || safeInteger(value, MAX_DURATION_MS);
}

function nullableCount(value) {
  return value === null || safeInteger(value, MAX_GENERATION);
}

export function validateObservabilityEventInput(value) {
  try {
    if (!plainRecord(value) || !hasExactKeys(value, EVENT_KEYS)) return false;
    return (
      value.schemaVersion === OBSERVABILITY_SCHEMA_VERSION
      && safeInteger(value.recordedAtMs, MAX_TIMESTAMP_MS)
      && safeIdentity(value.diagnosticSessionId)
      && PROCESS_ROLES.has(value.processRole)
      && safeIdentity(value.processInstanceId)
      && nullableGeneration(value.navigationGeneration)
      && safeIdentity(value.navigationId, true)
      && nullableGeneration(value.serviceGeneration)
      && safeIdentity(value.serviceInstanceId, true)
      && safeIdentity(value.operationId, true)
      && nullableGeneration(value.runtimeRequestId)
      && LAYERS.has(value.layer)
      && KINDS.has(value.kind)
      && EVENT_NAMES.has(value.name)
      && OUTCOMES.has(value.outcome)
      && nullableDuration(value.durationMs)
      && nullableCount(value.count)
      && (value.code === null || CODES.has(value.code))
      && matchesLifecycleTerminalTuple(value)
    );
  } catch {
    reportDiagnosticSinkFailure("observability.event.validation");
    return false;
  }
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === ""
    || (!relative.startsWith(`..${path.sep}`)
      && relative !== ".."
      && !path.isAbsolute(relative))
  );
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function directoryIdentity(metadata) {
  return { dev: metadata.dev, ino: metadata.ino };
}

async function requireCanonicalDirectory(
  candidate,
  { create = false, ensurePrivate = false, requirePrivate = false } = {},
) {
  let handle = null;
  if (create) {
    try {
      await mkdir(candidate, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") {
        reportDiagnosticSinkFailure("observability.directory.create");
        throw error;
      }
    }
  }
  try {
    handle = await open(
      candidate,
      constants.O_RDONLY
        | (constants.O_DIRECTORY ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = await handle.stat();
    const linked = await lstat(candidate);
    const canonical = await realpath(candidate);
    if (
      !opened.isDirectory()
      || !linked.isDirectory()
      || linked.isSymbolicLink()
      || !sameIdentity(opened, linked)
    )
      throw new Error("unsafe-directory");
    if (ensurePrivate && process.platform !== "win32")
      await handle.chmod(0o700);
    const final = await handle.stat();
    const named = await lstat(candidate);
    const canonicalAfter = await realpath(candidate);
    if (
      !final.isDirectory()
      || !named.isDirectory()
      || named.isSymbolicLink()
      || !sameIdentity(opened, final)
      || !sameIdentity(opened, named)
      || canonicalAfter !== canonical
      || (requirePrivate
        && process.platform !== "win32"
        && (final.mode & 0o077) !== 0)
    ) {
      throw new Error("unsafe-directory");
    }
    return { canonical, identity: directoryIdentity(final) };
  } finally {
    await handle?.close().catch(() => {
      reportDiagnosticSinkFailure("observability.directory.close");
    });
  }
}

async function prepareStoreDirectory(dataRoot, { create = true } = {}) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) return null;
  try {
    const root = await requireCanonicalDirectory(path.resolve(dataRoot));
    const diagnosticsPath = path.join(root.canonical, "diagnostics");
    const diagnostics = await requireCanonicalDirectory(diagnosticsPath, {
      create,
      ensurePrivate: create,
      requirePrivate: true,
    });
    const storePath = path.join(diagnostics.canonical, "observability-v1");
    const store = await requireCanonicalDirectory(storePath, {
      create,
      ensurePrivate: create,
      requirePrivate: true,
    });
    if (!isContained(root.canonical, store.canonical)) return null;
    return {
      root: root.canonical,
      rootIdentity: root.identity,
      directory: store.canonical,
      directoryIdentity: store.identity,
      manifest: path.join(store.canonical, MANIFEST_FILE),
      current: path.join(store.canonical, CURRENT_FILE),
      previous: path.join(store.canonical, PREVIOUS_FILE),
    };
  } catch {
    reportDiagnosticSinkFailure("observability.directory.prepare");
    return null;
  }
}

function sameContainment(left, right) {
  return (
    right !== null
    && left.root === right.root
    && left.directory === right.directory
    && sameIdentity(left.rootIdentity, right.rootIdentity)
    && sameIdentity(left.directoryIdentity, right.directoryIdentity)
  );
}

const STORE_MANIFEST = Object.freeze({
  schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
  kind: STORE_KIND,
  eventSchemaVersion: OBSERVABILITY_SCHEMA_VERSION,
  maxRecordBytes: OBSERVABILITY_RECORD_MAX_BYTES,
  maxFileBytes: OBSERVABILITY_FILE_MAX_BYTES,
  maxGenerations: 2,
  maxTotalBytes: OBSERVABILITY_TOTAL_MAX_BYTES,
});
const STORE_MANIFEST_KEYS = new Set(Object.keys(STORE_MANIFEST));

function validStoreManifest(value) {
  return (
    plainRecord(value)
    && hasExactKeys(value, STORE_MANIFEST_KEYS)
    && Object.entries(STORE_MANIFEST).every(
      ([key, expected]) => value[key] === expected,
    )
  );
}

async function createOrValidateManifest(containment, syncManifestHandle) {
  const body = Buffer.from(`${JSON.stringify(STORE_MANIFEST)}\n`, "utf8");
  if (!(await recoverManifestPublication(containment))) return false;
  const existing = await inspectOwnedFile(containment.manifest, containment);
  if (!existing.valid) return false;
  if (existing.exists) return validStoredManifest(containment);

  const staging = path.join(containment.directory, MANIFEST_STAGING_FILE);
  let handle = null;
  let stagingIdentity = null;
  let publishedIdentity = null;
  try {
    handle = await open(
      staging,
      constants.O_CREAT
        | constants.O_EXCL
        | constants.O_WRONLY
        | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const opened = await handle.stat();
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1)
      return false;
    stagingIdentity = directoryIdentity(opened);
    await handle.writeFile(body);
    await syncManifestHandle(handle);
    const afterWrite = await handle.stat();
    if (!sameIdentity(opened, afterWrite) || afterWrite.size !== body.length)
      return false;
    await handle.close();
    handle = null;
    await link(staging, containment.manifest);
    const published = await lstat(containment.manifest);
    if (
      !published.isFile()
      || published.isSymbolicLink()
      || !sameIdentity(published, stagingIdentity)
    )
      return false;
    publishedIdentity = directoryIdentity(published);
    if (published.nlink !== 2) return false;
    await unlink(staging);
    stagingIdentity = null;
    const final = await lstat(containment.manifest);
    if (
      !final.isFile()
      || final.isSymbolicLink()
      || final.nlink !== 1
      || !sameIdentity(final, published)
    )
      return false;
    await syncDirectory(containment.directory);
    publishedIdentity = null;
    return validStoredManifest(containment);
  } catch {
    reportDiagnosticSinkFailure("observability.manifest.publish");
    return false;
  } finally {
    await handle?.close().catch(() => {
      reportDiagnosticSinkFailure("observability.manifest.close");
    });
    if (publishedIdentity !== null) {
      await removeOwnedExportFile(containment.manifest, publishedIdentity);
    }
    if (stagingIdentity !== null)
      await removeOwnedExportFile(staging, stagingIdentity);
  }
}

async function recoverManifestPublication(containment) {
  const staging = path.join(containment.directory, MANIFEST_STAGING_FILE);
  let staged;
  try {
    staged = await lstat(staging);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      reportDiagnosticSinkFailure("observability.manifest.staging-inspect");
    }
    return error?.code === "ENOENT";
  }
  if (!safeManifestStaging(staged)) return false;
  let final;
  try {
    final = await lstat(containment.manifest);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      reportDiagnosticSinkFailure("observability.manifest.final-inspect");
      return false;
    }
    final = null;
  }
  if (final !== null) {
    if (!final.isFile() || final.isSymbolicLink()) return false;
    if (
      sameIdentity(staged, final)
      && staged.nlink === 2
      && final.nlink === 2
    ) {
      await unlink(staging);
      await syncDirectory(containment.directory);
      return true;
    }
    if (staged.nlink !== 1 || final.nlink !== 1) return false;
    await unlink(staging);
    await syncDirectory(containment.directory);
    return true;
  }
  if (staged.nlink !== 1) return false;
  const read = await readOwnedFile(staging, containment, 4096);
  let valid = false;
  if (read.ok) {
    try {
      valid = validStoreManifest(JSON.parse(read.bytes.toString("utf8")));
    } catch {
      reportDiagnosticSinkFailure("observability.manifest.staging-parse");
      valid = false;
    }
  }
  if (!valid) {
    await unlink(staging);
    await syncDirectory(containment.directory);
    return true;
  }
  await link(staging, containment.manifest);
  const published = await lstat(containment.manifest);
  if (
    !published.isFile()
    || published.isSymbolicLink()
    || published.nlink !== 2
    || !sameIdentity(published, staged)
  )
    return false;
  await unlink(staging);
  await syncDirectory(containment.directory);
  return true;
}

function safeManifestStaging(metadata) {
  return (
    metadata.isFile()
    && !metadata.isSymbolicLink()
    && metadata.nlink >= 1
    && metadata.nlink <= 2
    && metadata.size <= 4096
    && (process.platform === "win32" || (metadata.mode & 0o077) === 0)
  );
}

async function validStoredManifest(containment) {
  const read = await readOwnedFile(containment.manifest, containment, 4096);
  if (!read.ok) return false;
  try {
    return validStoreManifest(JSON.parse(read.bytes.toString("utf8")));
  } catch {
    reportDiagnosticSinkFailure("observability.manifest.parse");
    return false;
  }
}

async function inspectOwnedFile(candidate, containment) {
  try {
    const linked = await lstat(candidate);
    if (
      !linked.isFile()
      || linked.isSymbolicLink()
      || linked.nlink !== 1
      || (process.platform !== "win32" && (linked.mode & 0o077) !== 0)
    ) {
      return { exists: true, valid: false, size: linked.size };
    }
    const canonical = await realpath(candidate);
    if (!isContained(containment.directory, canonical)) {
      return { exists: true, valid: false, size: linked.size };
    }
    const named = await stat(candidate);
    if (!named.isFile() || named.nlink !== 1 || !sameIdentity(linked, named)) {
      return { exists: true, valid: false, size: named.size };
    }
    return {
      exists: true,
      valid: true,
      size: named.size,
      dev: named.dev,
      ino: named.ino,
    };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      reportDiagnosticSinkFailure("observability.generation.inspect");
    }
    return error?.code === "ENOENT"
      ? { exists: false, valid: true, size: 0 }
      : { exists: false, valid: false, size: 0 };
  }
}

async function openOwnedFile(candidate, containment, flags, mode = 0o600) {
  const handle = await open(
    candidate,
    flags | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  try {
    const opened = await handle.stat();
    const linked = await lstat(candidate);
    const canonical = await realpath(candidate);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || !linked.isFile()
      || linked.isSymbolicLink()
      || linked.nlink !== 1
      || (process.platform !== "win32" && (linked.mode & 0o077) !== 0)
      || !sameIdentity(opened, linked)
      || !isContained(containment.directory, canonical)
    ) {
      throw new Error("unsafe-file");
    }
    return { handle, identity: directoryIdentity(opened), size: opened.size };
  } catch (error) {
    await handle.close().catch(() => {
      reportDiagnosticSinkFailure("observability.file.rejected-close");
    });
    throw error;
  }
}

async function readOwnedFile(candidate, containment, maximum) {
  let opened = null;
  try {
    const inspected = await inspectOwnedFile(candidate, containment);
    if (!inspected.valid || !inspected.exists || inspected.size > maximum) {
      return {
        ok: false,
        missing: !inspected.exists,
        oversized: inspected.size > maximum,
      };
    }
    opened = await openOwnedFile(candidate, containment, constants.O_RDONLY);
    if (opened.size > maximum)
      return { ok: false, missing: false, oversized: true };
    const bytes = await opened.handle.readFile();
    const after = await opened.handle.stat();
    const named = await stat(candidate);
    if (
      bytes.length > maximum
      || !sameIdentity(opened.identity, after)
      || !sameIdentity(opened.identity, named)
    ) {
      return { ok: false, missing: false, oversized: bytes.length > maximum };
    }
    return { ok: true, bytes };
  } catch {
    reportDiagnosticSinkFailure("observability.generation.read");
    return { ok: false, missing: false, oversized: false };
  } finally {
    await opened?.handle.close().catch(() => {
      reportDiagnosticSinkFailure("observability.generation.read-close");
    });
  }
}

async function rotate(containment) {
  const current = await inspectOwnedFile(containment.current, containment);
  const previous = await inspectOwnedFile(containment.previous, containment);
  if (!current.valid || !previous.valid || !current.exists)
    return current.valid && !current.exists;
  if (
    current.size > OBSERVABILITY_FILE_MAX_BYTES
    || (previous.exists && previous.size > OBSERVABILITY_FILE_MAX_BYTES)
  )
    return false;
  if (previous.exists) await unlink(containment.previous);
  const beforeRename = await inspectOwnedFile(containment.current, containment);
  if (!beforeRename.valid || !beforeRename.exists) return false;
  await rename(containment.current, containment.previous);
  const renamed = await inspectOwnedFile(containment.previous, containment);
  return (
    renamed.valid
    && renamed.exists
    && renamed.dev === beforeRename.dev
    && renamed.ino === beforeRename.ino
  );
}

async function appendRecordBatch(records, expectedContainment, syncHandle) {
  const containment = await prepareStoreDirectory(expectedContainment.root, {
    create: false,
  });
  if (!sameContainment(expectedContainment, containment))
    return { persisted: 0 };
  const current = await inspectOwnedFile(containment.current, containment);
  const previous = await inspectOwnedFile(containment.previous, containment);
  if (
    !current.valid
    || !previous.valid
    || current.size > OBSERVABILITY_FILE_MAX_BYTES
    || (previous.exists && previous.size > OBSERVABILITY_FILE_MAX_BYTES)
  ) {
    return { persisted: 0 };
  }
  let persisted = 0;
  while (persisted < records.length) {
    const generation = await inspectOwnedFile(containment.current, containment);
    if (!generation.valid || generation.size > OBSERVABILITY_FILE_MAX_BYTES) {
      return { persisted };
    }
    let batchBytes = 0;
    let batchEnd = persisted;
    while (
      batchEnd < records.length
      && generation.size + batchBytes + records[batchEnd].length
        <= OBSERVABILITY_FILE_MAX_BYTES
    ) {
      batchBytes += records[batchEnd].length;
      batchEnd += 1;
    }
    if (batchEnd === persisted) {
      if (!(await rotate(containment))) return { persisted };
      continue;
    }
    const bytes = Buffer.concat(records.slice(persisted, batchEnd), batchBytes);
    if (!(await appendBytes(bytes, containment, syncHandle)))
      return { persisted };
    persisted = batchEnd;
  }
  return { persisted };
}

async function appendBytes(bytes, containment, syncHandle) {
  let opened = null;
  let initialSize = 0;
  try {
    opened = await openOwnedFile(
      containment.current,
      containment,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY,
    );
    initialSize = opened.size;
    if (initialSize + bytes.length > OBSERVABILITY_FILE_MAX_BYTES) return false;
    let offset = 0;
    while (offset < bytes.length) {
      const result = await opened.handle.write(
        bytes,
        offset,
        bytes.length - offset,
        null,
      );
      if (result.bytesWritten <= 0) throw new Error("append-stalled");
      offset += result.bytesWritten;
    }
    await syncHandle(opened.handle);
    const after = await opened.handle.stat();
    const named = await stat(containment.current);
    return (
      sameIdentity(opened.identity, after)
      && sameIdentity(opened.identity, named)
      && after.size === initialSize + bytes.length
    );
  } catch {
    reportDiagnosticSinkFailure("observability.batch.append");
    if (opened !== null) {
      await opened.handle.truncate(initialSize).catch(() => {
        reportDiagnosticSinkFailure("observability.batch.rollback");
      });
      await opened.handle.datasync().catch(() => {
        reportDiagnosticSinkFailure("observability.batch.rollback-sync");
      });
    }
    return false;
  } finally {
    await opened?.handle.close().catch(() => {
      reportDiagnosticSinkFailure("observability.batch.close");
    });
  }
}

function safeEnvironment(value) {
  try {
    if (
      !plainRecord(value)
      || !Object.keys(value).every((key) => ENVIRONMENT_KEYS.has(key))
    ) {
      return null;
    }
    if (
      !["appVersion", "platform", "arch", "build"].every((key) =>
        Object.hasOwn(value, key),
      )
    ) {
      return null;
    }
    const result = {};
    for (const [key, candidate] of Object.entries(value)) {
      if (
        key === "platform"
        && !["darwin", "win32", "linux"].includes(candidate)
      )
        return null;
      if (key === "arch" && !["arm64", "x64"].includes(candidate)) return null;
      if (key === "build" && !["development", "packaged"].includes(candidate))
        return null;
      if (
        key === "observabilityMode"
        && !["detailed", "bounded"].includes(candidate)
      )
        return null;
      if (
        !["platform", "arch", "build", "observabilityMode"].includes(key)
        && (typeof candidate !== "string" || !SAFE_VERSION.test(candidate))
      )
        return null;
      result[key] = candidate;
    }
    return result;
  } catch {
    reportDiagnosticSinkFailure("observability.environment.validation");
    return null;
  }
}

function decodeGeneration(bytes) {
  const events = [];
  let corruptRecords = 0;
  let futureSchemaRecords = 0;
  let truncated = false;
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (!line) {
      corruptRecords += 1;
      continue;
    }
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      reportDiagnosticSinkFailure("observability.generation.corrupt-line");
      corruptRecords += 1;
      truncated = true;
      break;
    }
    if (
      plainRecord(value)
      && Number.isInteger(value.schemaVersion)
      && value.schemaVersion > OBSERVABILITY_SCHEMA_VERSION
    ) {
      futureSchemaRecords += 1;
      continue;
    }
    if (!validateObservabilityEventInput(value)) {
      corruptRecords += 1;
      continue;
    }
    const encoded = Buffer.byteLength(`${JSON.stringify(value)}\n`, "utf8");
    if (encoded > OBSERVABILITY_RECORD_MAX_BYTES) {
      corruptRecords += 1;
      continue;
    }
    events.push(value);
  }
  return { events, corruptRecords, futureSchemaRecords, truncated };
}

async function readRetainedEvents(containment) {
  const events = [];
  const missingGenerations = [];
  let corruptRecords = 0;
  let futureSchemaRecords = 0;
  let truncated = false;
  for (const [name, candidate] of [
    ["previous", containment.previous],
    ["current", containment.current],
  ]) {
    const read = await readOwnedFile(
      candidate,
      containment,
      OBSERVABILITY_FILE_MAX_BYTES,
    );
    if (!read.ok) {
      if (!read.missing || containment.observedGenerations?.[name] === true) {
        missingGenerations.push(name);
        truncated ||= read.oversized;
      }
      continue;
    }
    const decoded = decodeGeneration(read.bytes);
    events.push(...decoded.events);
    corruptRecords += decoded.corruptRecords;
    futureSchemaRecords += decoded.futureSchemaRecords;
    truncated ||= decoded.truncated;
  }
  return {
    events,
    corruptRecords,
    futureSchemaRecords,
    missingGenerations,
    truncated,
  };
}

function buildBundle(
  retained,
  environment,
  createdAtMs,
  evidenceLoss,
  errorSnapshot,
  diagnosticSessionId,
) {
  const events = retained.events.filter(
    (event) => event.diagnosticSessionId === diagnosticSessionId,
  );
  const recorded = events.map(({ recordedAtMs }) => recordedAtMs);
  return {
    manifest: {
      bundleSchemaVersion: DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
      eventSchemaVersion: OBSERVABILITY_SCHEMA_VERSION,
      createdAtMs,
      environment,
      eventTimeRange:
        recorded.length === 0
          ? null
          : { startMs: Math.min(...recorded), endMs: Math.max(...recorded) },
      eventCount: events.length,
      corruptRecordCount: retained.corruptRecords,
      futureSchemaRecordCount: retained.futureSchemaRecords,
      missingGenerations: retained.missingGenerations,
      truncated: retained.truncated,
      limits: {
        maxRecordBytes: OBSERVABILITY_RECORD_MAX_BYTES,
        maxFileBytes: OBSERVABILITY_FILE_MAX_BYTES,
        maxTotalBytes: OBSERVABILITY_TOTAL_MAX_BYTES,
      },
      evidenceLoss,
      errorRecordSchemaVersion: errorSnapshot.recordSchemaVersion,
      errorRecordCount: errorSnapshot.records.length,
      corruptErrorRecordCount: errorSnapshot.corruptRecordCount,
      missingErrorGenerations: errorSnapshot.missingGenerations,
      errorLogTruncated: errorSnapshot.truncated,
    },
    events,
    errors: errorSnapshot.records,
  };
}

function buildLocalDiagnosticsHistory(retained, errorSnapshot, createdAtMs) {
  return {
    historySchemaVersion: LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
    createdAtMs,
    scope: "retained_local_generations",
    eventSchemaVersion: DIAGNOSTICS_EVENT_SCHEMA_VERSION,
    errorRecordSchemaVersion: DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION,
    historicalBuildCompleteness: "unknown",
    historicalQueueCompleteness: "unknown",
    generations: {
      event: ["previous", "current"],
      error: ["previous", "current"],
      missingEvent: retained.missingGenerations,
      missingError: errorSnapshot.missingGenerations,
    },
    integrity: {
      corruptEventRecordCount: retained.corruptRecords,
      futureEventSchemaRecordCount: retained.futureSchemaRecords,
      eventLogTruncated: retained.truncated,
      corruptErrorRecordCount: errorSnapshot.corruptRecordCount,
      errorLogTruncated: errorSnapshot.truncated,
    },
    events: retained.events,
    errors: errorSnapshot.records,
  };
}

function safeLossCount(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function safeEvidenceLoss(value, writerCounts, errorWriter) {
  if (value === undefined) {
    value = {
      schemaVersion: 1,
      scope: "current_diagnostic_session",
      priorSessions: "unknown",
      queues: {},
    };
  }
  if (
    !plainRecord(value)
    || Object.keys(value).sort().join("\0")
      !== ["priorSessions", "queues", "schemaVersion", "scope"]
        .sort()
        .join("\0")
    || value.schemaVersion !== 1
    || value.scope !== "current_diagnostic_session"
    || value.priorSessions !== "unknown"
    || !plainRecord(value.queues)
  )
    return null;
  const queues = {};
  for (const [queueId, snapshot] of Object.entries(value.queues)) {
    if (
      !LOSS_QUEUE_IDS.has(queueId)
      || !plainRecord(snapshot)
      || Object.keys(snapshot).some((key) => !LOSS_VALUE_KEYS.has(key))
      || Object.keys(snapshot).length !== LOSS_VALUE_KEYS.size
      || !["exact", "lower_bound", "unavailable"].includes(
        snapshot.completeness,
      )
      || !["accepted", "forwarded", "persisted", "dropped", "rejected"].every(
        (key) => safeLossCount(snapshot[key]),
      )
    )
      return null;
    queues[queueId] = { ...snapshot };
  }
  queues["electron.observabilityStore"] = {
    accepted: writerCounts.accepted,
    forwarded: null,
    persisted: writerCounts.persisted,
    dropped: writerCounts.dropped,
    rejected: writerCounts.rejected,
    completeness: "exact",
  };
  queues["electron.errorLog"] = { ...errorWriter };
  return {
    schemaVersion: 1,
    scope: "current_diagnostic_session",
    priorSessions: "unknown",
    queues,
  };
}

function safeErrorSnapshot(value) {
  if (value === undefined) {
    return {
      schemaVersion: 1,
      recordSchemaVersion: DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION,
      records: [],
      corruptRecordCount: 0,
      missingGenerations: [],
      truncated: false,
      writer: {
        accepted: 0,
        forwarded: null,
        persisted: 0,
        dropped: 0,
        rejected: 0,
        completeness: "unavailable",
      },
    };
  }
  if (
    !plainRecord(value)
    || Object.keys(value).sort().join("\0")
      !== [
        "corruptRecordCount",
        "missingGenerations",
        "recordSchemaVersion",
        "records",
        "schemaVersion",
        "truncated",
        "writer",
      ]
        .sort()
        .join("\0")
    || value.schemaVersion !== 1
    || value.recordSchemaVersion !== DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION
    || !Array.isArray(value.records)
    || value.records.some(
      (record) => validatePersistedDiagnosticRecord(record) === null,
    )
    || !Number.isSafeInteger(value.corruptRecordCount)
    || value.corruptRecordCount < 0
    || value.corruptRecordCount > 0x7fff_ffff
    || !Array.isArray(value.missingGenerations)
    || value.missingGenerations.some(
      (name) => !["previous", "current", "store"].includes(name),
    )
    || typeof value.truncated !== "boolean"
    || !plainRecord(value.writer)
    || Object.keys(value.writer).some((key) => !LOSS_VALUE_KEYS.has(key))
    || Object.keys(value.writer).length !== LOSS_VALUE_KEYS.size
    || !["exact", "lower_bound", "unavailable"].includes(
      value.writer.completeness,
    )
    || !["accepted", "forwarded", "persisted", "dropped", "rejected"].every(
      (key) => safeLossCount(value.writer[key]),
    )
  )
    return null;
  return {
    ...value,
    records: value.records.map(projectSupportErrorRecord),
    missingGenerations: [...new Set(value.missingGenerations)],
    writer: { ...value.writer },
  };
}

async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = await open(
    directory,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeOwnedExportFile(candidate, identity) {
  try {
    const current = await lstat(candidate);
    if (
      current.isFile()
      && !current.isSymbolicLink()
      && current.nlink >= 1
      && current.nlink <= 2
      && sameIdentity(current, identity)
    )
      await unlink(candidate);
  } catch {
    reportDiagnosticSinkFailure("observability.export.cleanup");
  }
}

async function publishBundle(
  target,
  body,
  { beforePublish = () => undefined } = {},
) {
  if (typeof target !== "string" || !path.isAbsolute(target)) {
    return { status: "failed", code: "diagnostics_export_invalid_target" };
  }
  const requestedDestination = path.resolve(target);
  const parentPath = path.dirname(requestedDestination);
  let parent;
  try {
    parent = await requireCanonicalDirectory(parentPath);
  } catch {
    reportDiagnosticSinkFailure("observability.export.parent");
    return { status: "failed", code: "diagnostics_export_invalid_target" };
  }
  const destination = path.join(
    parent.canonical,
    path.basename(requestedDestination),
  );
  const staging = path.join(
    parent.canonical,
    `.catalyst-diagnostics-${randomUUID()}.tmp`,
  );
  let stagingIdentity = null;
  let publishedIdentity = null;
  let handle = null;
  try {
    try {
      await lstat(destination);
      return { status: "failed", code: "diagnostics_export_conflict" };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        reportDiagnosticSinkFailure("observability.export.target-inspect");
        return { status: "failed", code: "diagnostics_export_invalid_target" };
      }
    }
    handle = await open(
      staging,
      constants.O_CREAT
        | constants.O_EXCL
        | constants.O_WRONLY
        | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const opened = await handle.stat();
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1)
      throw new Error("unsafe-staging");
    stagingIdentity = directoryIdentity(opened);
    await handle.writeFile(body);
    await handle.sync();
    const afterWrite = await handle.stat();
    if (!sameIdentity(opened, afterWrite) || afterWrite.size !== body.length)
      throw new Error("staging-changed");
    await handle.close();
    handle = null;
    const parentAfter = await requireCanonicalDirectory(parentPath);
    if (
      parentAfter.canonical !== parent.canonical
      || !sameIdentity(parentAfter.identity, parent.identity)
    ) {
      throw new Error("parent-changed");
    }
    await beforePublish();
    const parentBeforePublish = await requireCanonicalDirectory(parentPath);
    if (
      parentBeforePublish.canonical !== parent.canonical
      || !sameIdentity(parentBeforePublish.identity, parent.identity)
    ) {
      throw new Error("parent-changed");
    }
    await link(staging, destination);
    const published = await lstat(destination);
    if (
      !published.isFile()
      || published.isSymbolicLink()
      || published.nlink !== 2
      || !sameIdentity(published, stagingIdentity)
    )
      throw new Error("publish-changed");
    publishedIdentity = directoryIdentity(published);
    await unlink(staging);
    const final = await lstat(destination);
    if (
      !final.isFile()
      || final.isSymbolicLink()
      || final.nlink !== 1
      || !sameIdentity(final, published)
    )
      throw new Error("publish-changed");
    const parentAfterPublish = await requireCanonicalDirectory(
      parent.canonical,
    );
    if (
      parentAfterPublish.canonical !== parent.canonical
      || !sameIdentity(parentAfterPublish.identity, parent.identity)
    ) {
      throw new Error("parent-changed");
    }
    await syncDirectory(parent.canonical);
    stagingIdentity = null;
    publishedIdentity = null;
    return { status: "exported" };
  } catch (error) {
    reportDiagnosticSinkFailure("observability.export.publish");
    await handle?.close().catch(() => {
      reportDiagnosticSinkFailure("observability.export.close");
    });
    if (publishedIdentity !== null)
      await removeOwnedExportFile(destination, publishedIdentity);
    if (stagingIdentity !== null)
      await removeOwnedExportFile(staging, stagingIdentity);
    return {
      status: "failed",
      code:
        error?.code === "EEXIST"
          ? "diagnostics_export_conflict"
          : "diagnostics_export_failed",
    };
  }
}

export function openObservabilityStore(
  dataRoot,
  {
    beforeExportPublish = () => undefined,
    diagnosticsBundleMaxBytes = DIAGNOSTICS_BUNDLE_MAX_BYTES,
    now = Date.now,
    syncHandle = (handle) => handle.datasync(),
    syncManifestHandle = (handle) => handle.sync(),
  } = {},
) {
  const state = {
    accepting: true,
    accepted: 0,
    closePromise: null,
    collectionCut: null,
    drainPromise: null,
    dropped: 0,
    pending: 0,
    persisted: 0,
    queue: [],
    rejected: 0,
    waiters: [],
  };
  let operationTail = Promise.resolve();
  const runExclusive = (operation) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.catch(() => {
      reportDiagnosticSinkFailure("observability.queue.recover");
    });
    return result;
  };
  const ready = (async () => {
    const containment = await prepareStoreDirectory(dataRoot);
    if (
      containment === null
      || !(await createOrValidateManifest(containment, syncManifestHandle))
    )
      return null;
    const current = await inspectOwnedFile(containment.current, containment);
    const previous = await inspectOwnedFile(containment.previous, containment);
    if (
      !current.valid
      || !previous.valid
      || current.size > OBSERVABILITY_FILE_MAX_BYTES
      || previous.size > OBSERVABILITY_FILE_MAX_BYTES
    )
      return null;
    containment.observedGenerations = {
      current: current.exists,
      previous: previous.exists,
    };
    return containment;
  })().catch(() => {
    reportDiagnosticSinkFailure("observability.store.initialize");
    return null;
  });

  const resolveIdleWaiters = () => {
    if (state.pending !== 0) return;
    for (const resolve of state.waiters.splice(0)) resolve();
  };
  const drain = async () => {
    const containment = await ready;
    while (state.queue.length > 0) {
      const batch = state.queue.splice(0, 8);
      let persisted = 0;
      if (containment !== null) {
        try {
          const result = await runExclusive(() =>
            appendRecordBatch(batch, containment, syncHandle),
          );
          persisted = result.persisted;
        } catch {
          reportDiagnosticSinkFailure("observability.queue.batch");
          persisted = 0;
        }
      }
      state.persisted += persisted;
      if (containment !== null) {
        const [current, previous] = await Promise.all([
          inspectOwnedFile(containment.current, containment),
          inspectOwnedFile(containment.previous, containment),
        ]);
        if (current.valid && current.exists)
          containment.observedGenerations.current = true;
        if (previous.valid && previous.exists)
          containment.observedGenerations.previous = true;
      }
      state.dropped += batch.length - persisted;
      state.pending -= batch.length;
      if (persisted !== batch.length && state.queue.length > 0) {
        state.dropped += state.queue.length;
        state.pending -= state.queue.length;
        state.queue.length = 0;
      }
      resolveIdleWaiters();
    }
  };
  const scheduleDrain = () => {
    if (state.drainPromise !== null) return;
    state.drainPromise = Promise.resolve()
      .then(drain)
      .catch(() => {
        reportDiagnosticSinkFailure("observability.queue.drain");
      })
      .finally(() => {
        state.drainPromise = null;
        if (state.queue.length > 0) scheduleDrain();
        else resolveIdleWaiters();
      });
  };
  const flush = async () => {
    await ready;
    if (state.pending !== 0)
      await new Promise((resolve) => state.waiters.push(resolve));
    await state.drainPromise;
    return {
      accepted: state.accepted,
      persisted: state.persisted,
      dropped: state.dropped,
      rejected: state.rejected,
    };
  };
  const hasCapacity = () =>
    state.accepting
    && (state.collectionCut === null
      ? state.pending < OBSERVABILITY_QUEUE_CAPACITY
      : state.collectionCut.queue.length < OBSERVABILITY_QUEUE_CAPACITY);
  const collectBundleBytes = async (
    {
      collectionMode = "local",
      diagnosticSessionId,
      environment,
      evidenceLoss,
      errorSnapshot,
    } = {},
    frozenWriterCounts = null,
  ) => {
    if (!COLLECTION_MODES.has(collectionMode)) {
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    if (!safeIdentity(diagnosticSessionId)) {
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    const safe = safeEnvironment(environment);
    if (safe === null) {
      return {
        status: "failed",
        code: "diagnostics_export_invalid_environment",
      };
    }
    const writerCounts = frozenWriterCounts ?? (await flush());
    const retainedErrors = safeErrorSnapshot(errorSnapshot);
    if (retainedErrors === null) {
      reportDiagnosticSinkFailure("observability.export.error-snapshot");
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    const safeLoss = safeEvidenceLoss(
      evidenceLoss,
      writerCounts,
      retainedErrors.writer,
    );
    if (safeLoss === null) {
      reportDiagnosticSinkFailure("observability.export.loss-summary");
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    const containment = await ready;
    if (containment === null) {
      return { status: "failed", code: "diagnostics_export_unavailable" };
    }
    try {
      return await runExclusive(async () => {
        const current = await prepareStoreDirectory(containment.root, {
          create: false,
        });
        if (!sameContainment(containment, current)) {
          return { status: "failed", code: "diagnostics_export_unavailable" };
        }
        current.observedGenerations = { ...containment.observedGenerations };
        const retained = await readRetainedEvents(current);
        const createdAtMs = now();
        const supportErrors = {
          ...retainedErrors,
          records: retainedErrors.records.filter(
            (record) =>
              record.context?.diagnosticSessionId === diagnosticSessionId,
          ),
        };
        const bundle = buildBundle(
          retained,
          safe,
          createdAtMs,
          safeLoss,
          supportErrors,
          diagnosticSessionId,
        );
        const bundleBytes = Buffer.from(
          `${JSON.stringify(bundle, null, 2)}\n`,
          "utf8",
        );
        if (
          bundleBytes.length === 0
          || bundleBytes.length > diagnosticsBundleMaxBytes
        ) {
          reportDiagnosticSinkFailure("observability.export.bundle-size");
          return { status: "failed", code: "diagnostics_export_failed" };
        }
        if (collectionMode === "support")
          return { status: "collected", bundleBytes };
        const localHistory = buildLocalDiagnosticsHistory(
          retained,
          retainedErrors,
          createdAtMs,
        );
        const localHistoryBytes = Buffer.from(
          `${JSON.stringify(localHistory, null, 2)}\n`,
          "utf8",
        );
        if (
          localHistoryBytes.length === 0
          || localHistoryBytes.length > diagnosticsBundleMaxBytes
        ) {
          reportDiagnosticSinkFailure("observability.export.bundle-size");
          return { status: "failed", code: "diagnostics_export_failed" };
        }
        return { status: "collected", bundleBytes, localHistoryBytes };
      });
    } catch {
      reportDiagnosticSinkFailure("observability.export.orchestration");
      return { status: "failed", code: "diagnostics_export_failed" };
    }
  };

  const releaseCollectionCut = async (cut) => {
    if (state.collectionCut !== cut || cut.released) return false;
    cut.released = true;
    await cut.ready.catch(() => {
      reportDiagnosticSinkFailure("observability.collection-cut.release");
    });
    if (state.collectionCut !== cut) return false;
    state.collectionCut = null;
    state.rejected += cut.rejected;
    if (!state.accepting) {
      state.rejected += cut.queue.length;
      return true;
    }
    state.queue.push(...cut.queue);
    state.accepted += cut.queue.length;
    state.pending += cut.queue.length;
    if (cut.queue.length > 0) scheduleDrain();
    return true;
  };

  const beginCollectionCut = () => {
    if (state.collectionCut !== null)
      throw new Error("Observability collection cut is already active.");
    const cut = {
      queue: [],
      rejected: 0,
      released: false,
      ready: null,
    };
    state.collectionCut = cut;
    cut.ready = flush();
    return Object.freeze({
      async collectBundle(input, collectionMode) {
        if (state.collectionCut !== cut || cut.released) {
          return { status: "failed", code: "diagnostics_export_failed" };
        }
        return collectBundleBytes(
          { ...input, collectionMode },
          await cut.ready,
        );
      },
      release: () => releaseCollectionCut(cut),
    });
  };

  return {
    hasCapacity,
    write(value) {
      const cut = state.collectionCut;
      if (!hasCapacity() || !validateObservabilityEventInput(value)) {
        if (cut === null) state.rejected += 1;
        else cut.rejected += 1;
        return false;
      }
      let bytes;
      try {
        bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
      } catch {
        reportDiagnosticSinkFailure("observability.event.serialize");
        if (cut === null) state.rejected += 1;
        else cut.rejected += 1;
        return false;
      }
      if (bytes.length > OBSERVABILITY_RECORD_MAX_BYTES) {
        if (cut === null) state.rejected += 1;
        else cut.rejected += 1;
        return false;
      }
      if (cut !== null) {
        cut.queue.push(bytes);
        return true;
      }
      state.queue.push(bytes);
      state.accepted += 1;
      state.pending += 1;
      scheduleDrain();
      return true;
    },
    flush,
    beginCollectionCut,
    close() {
      if (state.closePromise !== null) return state.closePromise;
      state.accepting = false;
      state.closePromise = flush();
      return state.closePromise;
    },
    collectBundle: collectBundleBytes,
    publishCollectedBundle(target, bundleBytes) {
      if (
        !Buffer.isBuffer(bundleBytes)
        || bundleBytes.length === 0
        || bundleBytes.length > DIAGNOSTICS_BUNDLE_MAX_BYTES
      ) {
        return Promise.resolve({
          status: "failed",
          code: "diagnostics_export_failed",
        });
      }
      return publishBundle(target, bundleBytes, {
        beforePublish: beforeExportPublish,
      });
    },
    async exportBundle({
      target,
      diagnosticSessionId,
      environment,
      evidenceLoss,
      errorSnapshot,
    } = {}) {
      const collected = await collectBundleBytes({
        collectionMode: "support",
        diagnosticSessionId,
        environment,
        evidenceLoss,
        errorSnapshot,
      });
      if (collected.status !== "collected") return collected;
      return publishBundle(target, collected.bundleBytes, {
        beforePublish: beforeExportPublish,
      });
    },
  };
}
