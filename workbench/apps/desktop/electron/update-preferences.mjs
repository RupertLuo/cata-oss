// Boundary: Electron Main-only desktop update preferences stored under the active data root.

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const UPDATE_PREFERENCES_FILE = "update-preferences-v1.json";
export const UPDATE_PREFERENCES_MAX_BYTES = 4 * 1024;
export const DEFAULT_UPDATE_PREFERENCES = Object.freeze({
  automaticChecks: true,
  backgroundDownloads: true,
});
export const FUTURE_SCHEMA_UPDATE_PREFERENCES = Object.freeze({
  automaticChecks: false,
  backgroundDownloads: false,
});

const SCHEMA_VERSION = 1;
const SAFE_STAGING_TOKEN = /^[A-Za-z0-9-]{1,64}$/u;
const STORED_KEYS = new Set(["schemaVersion", "automaticChecks", "backgroundDownloads"]);
const PREFERENCE_KEYS = new Set(["automaticChecks", "backgroundDownloads"]);
const DEFAULT_FILE_SYSTEM = { lstat, open, realpath, rename, unlink };

const CLEANUP_FAILURE_CODE = "UPDATE_PREFERENCES_CLEANUP_FAILED";
const COMMIT_OUTCOME_UNCERTAIN_CODE = "UPDATE_PREFERENCES_COMMIT_OUTCOME_UNCERTAIN";
const LOAD_CORRUPT_CODE = "UPDATE_PREFERENCES_STORAGE_INVALID";
const LOAD_UNAVAILABLE_CODE = "UPDATE_PREFERENCES_STORAGE_UNAVAILABLE";

function preferenceError(code, message) {
  return Object.assign(new Error(message), { code });
}

function cleanupFailure() {
  return preferenceError(
    CLEANUP_FAILURE_CODE,
    "Desktop update preferences cleanup did not finish.",
  );
}

function loadFailure(code) {
  return preferenceError(code, "Desktop update preferences could not be loaded safely.");
}

function plainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function exactKeys(value, expected) {
  try {
    const keys = Object.keys(value);
    return keys.length === expected.size && keys.every((key) => expected.has(key));
  } catch {
    return false;
  }
}

function validPreferences(value) {
  return plainRecord(value)
    && exactKeys(value, PREFERENCE_KEYS)
    && typeof value.automaticChecks === "boolean"
    && typeof value.backgroundDownloads === "boolean";
}

function copyPreferences(value) {
  return {
    automaticChecks: value.automaticChecks,
    backgroundDownloads: value.backgroundDownloads,
  };
}

function decodeStoredPreferences(bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "corrupt" };
  }
  if (plainRecord(value)
    && Number.isSafeInteger(value.schemaVersion)
    && value.schemaVersion > SCHEMA_VERSION) {
    return { kind: "future" };
  }
  if (!plainRecord(value)
    || !exactKeys(value, STORED_KEYS)
    || value.schemaVersion !== SCHEMA_VERSION
    || typeof value.automaticChecks !== "boolean"
    || typeof value.backgroundDownloads !== "boolean") {
    return { kind: "corrupt" };
  }
  return { kind: "valid", preferences: copyPreferences(value) };
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function fileIdentity(metadata) {
  return { dev: metadata.dev, ino: metadata.ino };
}

function safePrivateFile(metadata) {
  return metadata.isFile()
    && !metadata.isSymbolicLink()
    && metadata.nlink === 1
    && metadata.size <= UPDATE_PREFERENCES_MAX_BYTES;
}

async function canonicalRoot(root, fileSystem) {
  let handle = null;
  try {
    handle = await fileSystem.open(
      root,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = await handle.stat();
    const linked = await fileSystem.lstat(root);
    const canonical = await fileSystem.realpath(root);
    if (!opened.isDirectory()
      || !linked.isDirectory()
      || linked.isSymbolicLink()
      || !sameIdentity(opened, linked)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_UNAVAILABLE",
        "The desktop update preferences data root is unsafe.",
      );
    }
    return { canonical, identity: fileIdentity(opened) };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // error-policy: best-effort root-handle cleanup evidence cannot replace containment validation
        recordElectronBestEffortFailure(
          "desktop-update.preferences.root-close",
          cleanupFailure(),
        );
      }
    }
  }
}

async function readOwnedFile(file, fileSystem) {
  let handle = null;
  try {
    const linked = await fileSystem.lstat(file);
    if (!safePrivateFile(linked)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_INVALID",
        "The desktop update preferences file is unsafe or oversized.",
      );
    }
    handle = await fileSystem.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!safePrivateFile(opened) || !sameIdentity(opened, linked)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_CHANGED",
        "The desktop update preferences file changed while it was being opened.",
      );
    }
    if (process.platform !== "win32" && (opened.mode & 0o077) !== 0) {
      await handle.chmod(0o600);
    }
    const hardened = await handle.stat();
    if (!safePrivateFile(hardened)
      || !sameIdentity(opened, hardened)
      || (process.platform !== "win32" && (hardened.mode & 0o077) !== 0)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_INVALID",
        "The desktop update preferences file is not private.",
      );
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const named = await fileSystem.lstat(file);
    if (bytes.length > UPDATE_PREFERENCES_MAX_BYTES
      || !safePrivateFile(after)
      || !safePrivateFile(named)
      || !sameIdentity(opened, after)
      || !sameIdentity(opened, named)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_CHANGED",
        "The desktop update preferences file changed while it was being read.",
      );
    }
    return { bytes, identity: fileIdentity(after) };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // error-policy: best-effort file-handle cleanup evidence cannot replace the read result
        recordElectronBestEffortFailure(
          "desktop-update.preferences.file-close",
          cleanupFailure(),
        );
      }
    }
  }
}

async function readStoredPreferences(root, fileSystem) {
  const containment = await canonicalRoot(root, fileSystem);
  const file = path.join(containment.canonical, UPDATE_PREFERENCES_FILE);
  try {
    const stored = await readOwnedFile(file, fileSystem);
    return { ...decodeStoredPreferences(stored.bytes), containment, file, identity: stored.identity };
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing", containment, file, identity: null };
    throw error;
  }
}

async function inspectCurrent(file, fileSystem) {
  try {
    const stored = await readOwnedFile(file, fileSystem);
    return { ...decodeStoredPreferences(stored.bytes), identity: stored.identity };
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing", identity: null };
    throw error;
  }
}

async function rootIsUnchanged(root, expected, fileSystem) {
  const current = await canonicalRoot(root, fileSystem);
  return current.canonical === expected.canonical
    && sameIdentity(current.identity, expected.identity);
}

async function targetIsUnchanged(file, expectedIdentity, fileSystem) {
  try {
    const current = await fileSystem.lstat(file);
    return expectedIdentity !== null
      && safePrivateFile(current)
      && sameIdentity(current, expectedIdentity);
  } catch (error) {
    return error?.code === "ENOENT" && expectedIdentity === null;
  }
}

async function removeOwnedTemporary(file, identity, fileSystem) {
  if (identity === null) return;
  try {
    const current = await fileSystem.lstat(file);
    if (current.isFile() && !current.isSymbolicLink() && sameIdentity(current, identity)) {
      await fileSystem.unlink(file);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function syncDirectory(directory, fileSystem) {
  if (process.platform === "win32") return;
  const handle = await fileSystem.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writePreferences(root, preferences, {
  fileSystem,
  generateId,
  syncFile,
  syncParent,
}) {
  const containment = await canonicalRoot(root, fileSystem);
  const target = path.join(containment.canonical, UPDATE_PREFERENCES_FILE);
  const current = await inspectCurrent(target, fileSystem);
  if (current.kind === "future") {
    throw preferenceError(
      "UPDATE_PREFERENCES_FUTURE_SCHEMA",
      "Desktop update preferences were written by a newer Cata version.",
    );
  }

  const document = {
    schemaVersion: SCHEMA_VERSION,
    ...copyPreferences(preferences),
  };
  const body = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
  if (body.length > UPDATE_PREFERENCES_MAX_BYTES) {
    throw preferenceError(
      "UPDATE_PREFERENCES_STORAGE_INVALID",
      "The desktop update preferences document is oversized.",
    );
  }

  const stagingToken = String(generateId());
  if (!SAFE_STAGING_TOKEN.test(stagingToken)) {
    throw preferenceError(
      "UPDATE_PREFERENCES_STORAGE_INVALID",
      "The desktop update preferences staging identity is invalid.",
    );
  }

  const temporary = path.join(
    containment.canonical,
    `.catalyst-update-preferences-${process.pid}-${stagingToken}.tmp`,
  );
  let handle = null;
  let temporaryIdentity = null;
  let published = false;
  try {
    handle = await fileSystem.open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const opened = await handle.stat();
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_INVALID",
        "The staged desktop update preferences file is unsafe.",
      );
    }
    temporaryIdentity = fileIdentity(opened);
    await handle.writeFile(body);
    await syncFile(handle);
    const staged = await handle.stat();
    if (!staged.isFile()
      || staged.isSymbolicLink()
      || staged.nlink !== 1
      || staged.size !== body.length
      || !sameIdentity(opened, staged)
      || (process.platform !== "win32" && (staged.mode & 0o077) !== 0)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_CHANGED",
        "The staged desktop update preferences file changed before publication.",
      );
    }
    await handle.close();
    handle = null;
    if (!await rootIsUnchanged(root, containment, fileSystem)
      || !await targetIsUnchanged(target, current.identity, fileSystem)
      || !await targetIsUnchanged(temporary, temporaryIdentity, fileSystem)) {
      throw preferenceError(
        "UPDATE_PREFERENCES_STORAGE_CHANGED",
        "Desktop update preferences changed before publication.",
      );
    }
    await fileSystem.rename(temporary, target);
    published = true;
    temporaryIdentity = null;
    try {
      await syncParent(containment.canonical, fileSystem);
    } catch {
      throw preferenceError(
        COMMIT_OUTCOME_UNCERTAIN_CODE,
        "Desktop update preferences may be visible but were not proven durable.",
      );
    }
    return copyPreferences(preferences);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // error-policy: best-effort staging-handle cleanup evidence preserves the primary write failure
        recordElectronBestEffortFailure(
          "desktop-update.preferences.staging-close",
          cleanupFailure(),
        );
      }
    }
    if (!published) {
      try {
        await removeOwnedTemporary(temporary, temporaryIdentity, fileSystem);
      } catch {
        // error-policy: best-effort owned-temp cleanup evidence preserves the primary write failure
        recordElectronBestEffortFailure(
          "desktop-update.preferences.temp-cleanup",
          cleanupFailure(),
        );
      }
    }
  }
}

export async function openUpdatePreferencesStore(dataRoot, dependencies = {}) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) {
    throw new TypeError("Electron user data root must be absolute.");
  }
  const root = path.resolve(dataRoot);
  const fileSystem = { ...DEFAULT_FILE_SYSTEM, ...dependencies.fileSystem };
  const generateId = dependencies.generateId ?? randomUUID;
  const syncFile = dependencies.syncFile ?? ((handle) => handle.sync());
  const syncParent = dependencies.syncParent ?? syncDirectory;
  let current = DEFAULT_UPDATE_PREFERENCES;
  let futureSchema = false;
  try {
    const stored = await readStoredPreferences(root, fileSystem);
    if (stored.kind === "valid") current = Object.freeze(stored.preferences);
    if (stored.kind === "corrupt") {
      // error-policy: best-effort fixed evidence records a safe default without exposing stored bytes
      recordElectronBestEffortFailure(
        "desktop-update.preferences.load-corrupt",
        loadFailure(LOAD_CORRUPT_CODE),
      );
    }
    futureSchema = stored.kind === "future";
    if (futureSchema) current = FUTURE_SCHEMA_UPDATE_PREFERENCES;
  } catch {
    // Missing, corrupt, unsafe, or unavailable preferences cannot block desktop startup.
    // error-policy: best-effort fixed evidence records the safe startup fallback without a data-root path
    recordElectronBestEffortFailure(
      "desktop-update.preferences.load-unavailable",
      loadFailure(LOAD_UNAVAILABLE_CODE),
    );
  }

  let writeQueue = Promise.resolve();
  return Object.freeze({
    read() {
      return copyPreferences(current);
    },
    write(preferences) {
      if (!validPreferences(preferences)) {
        return Promise.reject(new TypeError("Invalid desktop update preferences."));
      }
      const requested = copyPreferences(preferences);
      const operation = writeQueue.then(async () => {
        if (futureSchema) {
          throw preferenceError(
            "UPDATE_PREFERENCES_FUTURE_SCHEMA",
            "Desktop update preferences were written by a newer Cata version.",
          );
        }
        try {
          const saved = await writePreferences(root, requested, {
            fileSystem,
            generateId,
            syncFile,
            syncParent,
          });
          current = Object.freeze(saved);
          return copyPreferences(current);
        } catch (error) {
          if (error?.code === "UPDATE_PREFERENCES_FUTURE_SCHEMA") futureSchema = true;
          throw error;
        }
      });
      writeQueue = operation.then(
        () => ({ state: "succeeded" }),
        (error) => ({ error, state: "failed" }),
      );
      return operation;
    },
  });
}
