// Boundary: Electron desktop host; durable control-plane record for a data-root relocation that
// must execute in the next process before Chromium or Local Backend writers touch either root.

import path from "node:path";
import { constants as fsConstants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  open,
  realpath,
  rename,
  rm,
} from "node:fs/promises";

export const DATA_ROOT_RELOCATION_CONTROL_FILE = ".catalyst-data-root-relocation-v1.json";

const CONTROL_SCHEMA_VERSION = 1;
const CONTROL_KIND = "catalyst-data-root-relocation";
const MAX_CONTROL_BYTES = 64 * 1024;
const MAX_FAILURES = 8;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,95}$/u;
const FILE_ID = /^\d+$/u;

function relocationError(code, message) {
  return Object.assign(new Error(message), { code });
}

function exactKeys(value, expected) {
  return value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function validateRootPair(sourceRoot, targetRoot) {
  if (typeof sourceRoot !== "string"
    || typeof targetRoot !== "string"
    || !path.isAbsolute(sourceRoot)
    || !path.isAbsolute(targetRoot)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_PATH",
      "Data-root relocation paths must be absolute.",
    );
  }
  const source = path.resolve(sourceRoot);
  const target = path.resolve(targetRoot);
  if (source === target) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_SAME_PATH",
      "Data-root relocation paths must be distinct.",
    );
  }
  if (isWithin(source, target) || isWithin(target, source)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_NESTED_PATH",
      "Data-root relocation paths must not be nested.",
    );
  }
  return { source, target };
}

async function canonicalDirectoryDetails(value, operation) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_PATH",
      `${operation} must be an absolute directory.`,
    );
  }
  const resolved = path.resolve(value);
  let metadata;
  let canonical;
  try {
    [metadata, canonical] = await Promise.all([lstat(resolved, { bigint: true }), realpath(resolved)]);
  } catch {
    throw relocationError(
      "DATA_ROOT_RELOCATION_PATH_UNAVAILABLE",
      `${operation} is unavailable.`,
    );
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || canonical !== resolved) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_SYMLINK",
      `${operation} must be an existing canonical directory without symbolic links.`,
    );
  }
  return {
    root: canonical,
    identity: {
      device: metadata.dev.toString(),
      inode: metadata.ino.toString(),
    },
  };
}

async function canonicalDirectory(value, operation) {
  return (await canonicalDirectoryDetails(value, operation)).root;
}

async function canonicalControlRoot(controlRoot) {
  return canonicalDirectory(controlRoot, "The relocation control root");
}

function controlPath(controlRoot) {
  return path.join(controlRoot, DATA_ROOT_RELOCATION_CONTROL_FILE);
}

function historyFileName(record) {
  return `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${record.transactionId}.${record.status}.json`;
}

export function isDataRootRelocationControlFileName(name) {
  if (name === DATA_ROOT_RELOCATION_CONTROL_FILE) return true;
  const prefix = `${DATA_ROOT_RELOCATION_CONTROL_FILE}.`;
  if (typeof name !== "string" || !name.startsWith(prefix) || !name.endsWith(".json")) return false;
  const suffix = name.slice(prefix.length, -".json".length);
  const separator = suffix.lastIndexOf(".");
  if (separator <= 0) return false;
  return UUID.test(suffix.slice(0, separator))
    && ["failed", "succeeded"].includes(suffix.slice(separator + 1));
}

function digestPayload(payload) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function envelopeFor(payload) {
  return { payload, sha256: digestPayload(payload) };
}

function validTimestamp(value) {
  if (typeof value !== "string" || value.length > 40) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function validFailure(value) {
  return exactKeys(value, ["code", "occurredAt"])
    && FAILURE_CODE.test(value.code)
    && validTimestamp(value.occurredAt);
}

function validDirectoryIdentity(value) {
  return exactKeys(value, ["device", "inode"])
    && FILE_ID.test(value.device)
    && FILE_ID.test(value.inode);
}

function validSuccess(value) {
  return exactKeys(value, ["completedAt", "targetFingerprint"])
    && validTimestamp(value.completedAt)
    && SHA256.test(value.targetFingerprint);
}

function parsePayload(payload) {
  if (!exactKeys(payload, [
    "schemaVersion",
    "kind",
    "transactionId",
    "sourceRoot",
    "targetRoot",
    "sourceIdentity",
    "targetIdentity",
    "createdAt",
    "updatedAt",
    "status",
    "failures",
    "success",
  ])) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
      "The data-root relocation control record has an invalid shape.",
    );
  }
  const { source, target } = validateRootPair(payload.sourceRoot, payload.targetRoot);
  if (source !== payload.sourceRoot
    || target !== payload.targetRoot
    || payload.schemaVersion !== CONTROL_SCHEMA_VERSION
    || payload.kind !== CONTROL_KIND
    || !UUID.test(payload.transactionId ?? "")
    || !validDirectoryIdentity(payload.sourceIdentity)
    || !validDirectoryIdentity(payload.targetIdentity)
    || !validTimestamp(payload.createdAt)
    || !validTimestamp(payload.updatedAt)
    || !["pending", "failed", "succeeded"].includes(payload.status)
    || !Array.isArray(payload.failures)
    || payload.failures.length > MAX_FAILURES
    || !payload.failures.every(validFailure)
    || (payload.status === "succeeded" ? !validSuccess(payload.success) : payload.success !== null)
    || (payload.status === "failed" && payload.failures.length === 0)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
      "The data-root relocation control record failed validation.",
    );
  }
  return Object.freeze({
    ...payload,
    sourceIdentity: Object.freeze({ ...payload.sourceIdentity }),
    targetIdentity: Object.freeze({ ...payload.targetIdentity }),
    failures: Object.freeze(payload.failures.map((failure) => Object.freeze({ ...failure }))),
    success: payload.success ? Object.freeze({ ...payload.success }) : null,
  });
}

async function readOwnedControlFile(file) {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_CONTROL_BYTES) {
      throw relocationError(
        "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
        "The data-root relocation control record is not a bounded regular file.",
      );
    }
    return { bytes: await handle.readFile(), identity: metadata };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error?.code?.startsWith?.("DATA_ROOT_RELOCATION_")) throw error;
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
      "The data-root relocation control record could not be read safely.",
    );
  } finally {
    await handle?.close();
  }
}

function decodeControl(bytes) {
  let envelope;
  try {
    envelope = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
      "The data-root relocation control record is not valid JSON.",
    );
  }
  if (!exactKeys(envelope, ["payload", "sha256"])
    || !SHA256.test(envelope.sha256 ?? "")
    || envelope.sha256 !== digestPayload(envelope.payload)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
      "The data-root relocation control record failed its integrity check.",
    );
  }
  return parsePayload(envelope.payload);
}

async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeStagedControl(controlRoot, payload) {
  const target = controlPath(controlRoot);
  const staging = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const body = Buffer.from(`${JSON.stringify(envelopeFor(payload), null, 2)}\n`, "utf8");
  let handle;
  try {
    handle = await open(staging, "wx", 0o600);
    await handle.writeFile(body);
    await handle.sync();
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw relocationError(
        "DATA_ROOT_RELOCATION_CONTROL_TAMPERED",
        "The staged relocation control record changed before publication.",
      );
    }
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  } finally {
    await handle?.close();
  }
  return { staging, target };
}

async function publishNewControl(controlRoot, payload) {
  const { staging, target } = await writeStagedControl(controlRoot, payload);
  try {
    await link(staging, target);
    await rm(staging, { force: true });
    await syncDirectory(controlRoot);
  } catch (error) {
    await rm(staging, { force: true });
    if (error?.code === "EEXIST") {
      throw relocationError(
        "DATA_ROOT_RELOCATION_CONTROL_EXISTS",
        "A data-root relocation control record already exists.",
      );
    }
    throw error;
  }
}

async function replaceOwnedControl(controlRoot, identity, payload) {
  const { staging, target } = await writeStagedControl(controlRoot, payload);
  try {
    const retryDelays = process.platform === "win32" ? [10, 25, 50, 100, 200, 400, 800] : [];
    for (let attempt = 0; ; attempt += 1) {
      const current = await lstat(target);
      if (!current.isFile()
        || current.isSymbolicLink()
        || current.dev !== identity.dev
        || current.ino !== identity.ino) {
        throw relocationError(
          "DATA_ROOT_RELOCATION_CONTROL_CHANGED",
          "The data-root relocation control record changed during the operation.",
        );
      }
      const [replacement] = await Promise.allSettled([rename(staging, target)]);
      if (replacement.status === "fulfilled") break;
      const error = replacement.reason;
      if (retryDelays[attempt] === undefined
        || !["EACCES", "EBUSY", "EPERM"].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
    }
    await syncDirectory(controlRoot);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}

function nowIso(now) {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_TIME",
      "The data-root relocation timestamp is invalid.",
    );
  }
  return date.toISOString();
}

async function readControlWithIdentity(controlRoot) {
  const root = await canonicalControlRoot(controlRoot);
  const stored = await readOwnedControlFile(controlPath(root));
  if (!stored) return { root, record: null, identity: null };
  return { root, record: decodeControl(stored.bytes), identity: stored.identity };
}

export async function createPendingDataRootRelocation(controlRoot, request, {
  generateTransactionId = randomUUID,
  now = () => new Date(),
} = {}) {
  if (!exactKeys(request, ["sourceRoot", "targetRoot"])) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_REQUEST",
      "A data-root relocation request must contain only sourceRoot and targetRoot.",
    );
  }
  const root = await canonicalControlRoot(controlRoot);
  const [source, target] = await Promise.all([
    canonicalDirectoryDetails(request.sourceRoot, "The relocation source"),
    canonicalDirectoryDetails(request.targetRoot, "The relocation target"),
  ]);
  validateRootPair(source.root, target.root);
  const transactionId = String(generateTransactionId()).toLowerCase();
  if (!UUID.test(transactionId)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_TRANSACTION",
      "The data-root relocation transaction id is invalid.",
    );
  }
  const createdAt = nowIso(now);
  const payload = {
    schemaVersion: CONTROL_SCHEMA_VERSION,
    kind: CONTROL_KIND,
    transactionId,
    sourceRoot: source.root,
    targetRoot: target.root,
    sourceIdentity: source.identity,
    targetIdentity: target.identity,
    createdAt,
    updatedAt: createdAt,
    status: "pending",
    failures: [],
    success: null,
  };
  await publishNewControl(root, payload);
  return parsePayload(payload);
}

export async function readDataRootRelocation(controlRoot) {
  return (await readControlWithIdentity(controlRoot)).record;
}

export async function validateDataRootRelocationEndpoints(record) {
  const parsed = parsePayload(record);
  const [source, target] = await Promise.all([
    canonicalDirectoryDetails(parsed.sourceRoot, "The relocation source"),
    canonicalDirectoryDetails(parsed.targetRoot, "The relocation target"),
  ]);
  if (source.root !== parsed.sourceRoot
    || target.root !== parsed.targetRoot
    || source.identity.device !== parsed.sourceIdentity.device
    || source.identity.inode !== parsed.sourceIdentity.inode
    || target.identity.device !== parsed.targetIdentity.device
    || target.identity.inode !== parsed.targetIdentity.inode) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_ENDPOINT_CHANGED",
      "The data-root relocation endpoints no longer match their recorded identities.",
    );
  }
  return parsed;
}

async function updateControl(controlRoot, transactionId, transition) {
  const { root, record, identity } = await readControlWithIdentity(controlRoot);
  if (!record || !identity) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_MISSING",
      "The data-root relocation control record is missing.",
    );
  }
  if (record.transactionId !== transactionId) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_TRANSACTION_MISMATCH",
      "The data-root relocation transaction does not own this control record.",
    );
  }
  const next = transition(record);
  await replaceOwnedControl(root, identity, next);
  return parsePayload(next);
}

export async function markDataRootRelocationSucceeded(
  controlRoot,
  transactionId,
  proof,
  { now = () => new Date() } = {},
) {
  if (!exactKeys(proof, ["targetFingerprint"])
    || !SHA256.test(proof.targetFingerprint ?? "")) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_PROOF",
      "A completed relocation requires a target fingerprint.",
    );
  }
  return updateControl(controlRoot, transactionId, (record) => {
    if (record.status === "succeeded") return record;
    if (record.status !== "pending") {
      throw relocationError(
        "DATA_ROOT_RELOCATION_INVALID_STATE",
        "Only a pending data-root relocation can succeed.",
      );
    }
    const completedAt = nowIso(now);
    return {
      ...record,
      updatedAt: completedAt,
      status: "succeeded",
      success: { completedAt, targetFingerprint: proof.targetFingerprint },
    };
  });
}

export async function markDataRootRelocationFailed(
  controlRoot,
  transactionId,
  failure,
  { now = () => new Date() } = {},
) {
  if (!exactKeys(failure, ["code"]) || !FAILURE_CODE.test(failure.code ?? "")) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_FAILURE",
      "A failed relocation requires one bounded error code.",
    );
  }
  return updateControl(controlRoot, transactionId, (record) => {
    if (record.status === "failed") return record;
    if (record.status !== "pending") {
      throw relocationError(
        "DATA_ROOT_RELOCATION_INVALID_STATE",
        "Only a pending data-root relocation can fail.",
      );
    }
    const occurredAt = nowIso(now);
    return {
      ...record,
      updatedAt: occurredAt,
      status: "failed",
      failures: [...record.failures, { code: failure.code, occurredAt }].slice(-MAX_FAILURES),
      success: null,
    };
  });
}

export async function retryDataRootRelocation(
  controlRoot,
  transactionId,
  { now = () => new Date() } = {},
) {
  return updateControl(controlRoot, transactionId, (record) => {
    if (record.status === "pending") return record;
    if (record.status !== "failed") {
      throw relocationError(
        "DATA_ROOT_RELOCATION_INVALID_STATE",
        "Only a failed data-root relocation can be retried.",
      );
    }
    return {
      ...record,
      updatedAt: nowIso(now),
      status: "pending",
      success: null,
    };
  });
}

// Preserve one terminal transaction as immutable history, then free the active control name for a
// later relocation. Linking before unlinking keeps evidence recoverable across a process crash; a
// retry accepts only the exact same inode at both names and finishes the interrupted archive.
export async function archiveTerminalDataRootRelocation(controlRoot, transactionId) {
  const { root, record, identity } = await readControlWithIdentity(controlRoot);
  if (!record || !identity) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_CONTROL_MISSING",
      "The data-root relocation control record is missing.",
    );
  }
  if (record.transactionId !== transactionId) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_TRANSACTION_MISMATCH",
      "The data-root relocation transaction does not own this control record.",
    );
  }
  if (!["failed", "succeeded"].includes(record.status)) {
    throw relocationError(
      "DATA_ROOT_RELOCATION_INVALID_STATE",
      "A pending data-root relocation cannot be archived.",
    );
  }

  const active = controlPath(root);
  const archive = path.join(root, historyFileName(record));
  let linked = false;
  try {
    await link(active, archive);
    linked = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }

  let activeIdentity;
  let archiveIdentity;
  try {
    [activeIdentity, archiveIdentity] = await Promise.all([lstat(active), lstat(archive)]);
  } catch (error) {
    if (linked) await rm(archive, { force: true });
    throw error;
  }
  const identityMatches = (metadata) => metadata.isFile()
    && !metadata.isSymbolicLink()
    && metadata.dev === identity.dev
    && metadata.ino === identity.ino;
  if (!identityMatches(activeIdentity) || !identityMatches(archiveIdentity)) {
    if (linked && identityMatches(archiveIdentity)) await rm(archive, { force: true });
    throw relocationError(
      linked
        ? "DATA_ROOT_RELOCATION_CONTROL_CHANGED"
        : "DATA_ROOT_RELOCATION_HISTORY_CONFLICT",
      "The terminal relocation record could not be archived without overwriting evidence.",
    );
  }

  await rm(active);
  await syncDirectory(root);
  return Object.freeze({ archiveFile: path.basename(archive), record });
}
