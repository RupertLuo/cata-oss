// Boundary: Electron desktop host; resolves the on-disk user-data root before core start.
// Must be safe to call before app "ready" — uses only synchronous fs and app.getPath("appData").

import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

// New default lives under a distinct directory so it never collides with the legacy
// "Catalyst" folder shared by the old IB-Tools build and earlier preview builds.
const DEFAULT_DIR_NAME = "catalyst_agent";
// The pointer always lives at the *default* location (a stable, install-independent path
// that survives updates/reinstalls), even when the real data root is elsewhere.
const POINTER_FILE = "data-location.json";
// Self-describing marker written into whichever directory is the active root. Used to
// validate a user-picked folder really is our data root during "locate existing data".
const ROOT_MARKER = ".catalyst-data-root.json";
const ROOT_MARKER_SCHEMA = 1;
const BLOCKING_FREE_BYTES = 100n * 1024n * 1024n;
const WARNING_FREE_BYTES = 500n * 1024n * 1024n;

export function defaultDataRoot(app) {
  return path.join(app.getPath("appData"), DEFAULT_DIR_NAME);
}

function pointerPath(app) {
  return path.join(defaultDataRoot(app), POINTER_FILE);
}

function readPointer(app) {
  try {
    const file = pointerPath(app);
    const metadata = lstatSync(file);
    if (
      !metadata.isFile()
      || metadata.isSymbolicLink()
      || metadata.size > 64 * 1024
    ) {
      return { root: null, warning: { kind: "pointer-unreadable" } };
    }
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed.root === "string" && parsed.root.trim()) {
      return { root: path.resolve(parsed.root.trim()), warning: null };
    }
    return {
      root: null,
      warning: { kind: "pointer-unreadable" },
    };
  } catch (error) {
    if (error?.code === "ENOENT") return { root: null, warning: null };
    // error-policy: best-effort pointer diagnostics accompany an authoritative recovery fallback
    recordElectronBestEffortFailure("data-root.pointer.read", error);
    return {
      root: null,
      warning: { kind: "pointer-unreadable" },
    };
  }
}

// A directory qualifies as our data root if it carries the marker, or predates the marker
// but clearly holds recognizable data (tolerant of roots created before this feature).
export function isValidDataRoot(root) {
  try {
    if (!root || !existsSync(root)) return false;
    const rootMetadata = lstatSync(root);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink())
      return false;
    const marker = path.join(root, ROOT_MARKER);
    if (existsSync(marker)) {
      const markerMetadata = lstatSync(marker);
      if (
        !markerMetadata.isFile()
        || markerMetadata.isSymbolicLink()
        || markerMetadata.size > 4096
      ) {
        return false;
      }
      const value = JSON.parse(readFileSync(marker, "utf8"));
      return (
        value?.schemaVersion === ROOT_MARKER_SCHEMA
        && value?.app === "catalyst-workbench"
      );
    }
    const settings = path.join(root, "settings-v1.json");
    if (existsSync(settings)) {
      const metadata = lstatSync(settings);
      return metadata.isFile() && !metadata.isSymbolicLink();
    }
    const agentHome = path.join(root, "runtime", "agent-home");
    if (existsSync(agentHome)) {
      const metadata = lstatSync(agentHome);
      return metadata.isDirectory() && !metadata.isSymbolicLink();
    }
    return false;
  } catch {
    return false;
  }
}

export function writeRootMarker(root) {
  const marker = path.join(root, ROOT_MARKER);
  let temporary = null;
  try {
    ensurePlainDirectoryTree(root);
    if (!existsSync(marker)) {
      temporary = `${marker}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify(
          { schemaVersion: ROOT_MARKER_SCHEMA, app: "catalyst-workbench" },
          null,
          2,
        )}\n`,
        { flag: "wx", mode: 0o600 },
      );
      try {
        renameSync(temporary, marker);
        temporary = null;
      } catch (publishError) {
        // A concurrent resolver may publish the same immutable marker first. Treat that as a
        // successful race only after the now-visible destination validates below.
        if (!existsSync(marker)) throw publishError;
      }
    }
  } catch (error) {
    // error-policy: best-effort root marker persistence cannot block an otherwise usable data root
    recordElectronBestEffortFailure("data-root.marker.write", error);
  } finally {
    if (temporary) {
      try {
        unlinkSync(temporary);
      } catch (cleanupError) {
        if (cleanupError?.code !== "ENOENT") {
          recordElectronBestEffortFailure(
            "data-root.marker.staging-cleanup",
            cleanupError,
          );
        }
      }
    }
  }
}

// Persist a custom root choice into the pointer at the fixed default location.
// Callers (settings IPC) are responsible for having already created/populated `root`.
export function setCustomDataRoot(app, root) {
  const resolved = path.resolve(root);
  const def = defaultDataRoot(app);
  ensurePlainDirectoryTree(def);
  writeRootMarker(resolved);
  if (!isValidDataRoot(resolved)) {
    throw new Error(
      "The verified Cata relocation target is no longer a valid data root.",
    );
  }
  const target = pointerPath(app);
  if (existsSync(target)) {
    const metadata = lstatSync(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("The Cata data-location pointer is unsafe.");
    }
  }
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      tmp,
      `${JSON.stringify({ root: resolved, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") {
        // error-policy: best-effort pointer staging cleanup cannot replace the pointer failure
        recordElectronBestEffortFailure(
          "data-root.pointer.staging-cleanup",
          cleanupError,
        );
      }
    }
    throw error;
  }
  return resolved;
}

// Remove the pointer so the app falls back to the default root on next launch.
export function clearCustomDataRoot(app) {
  try {
    unlinkSync(pointerPath(app));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // error-policy: best-effort pointer cleanup cannot change the selected default root
      recordElectronBestEffortFailure("data-root.pointer.clear", error);
    }
  }
}

// Commit a relocation only after the next-start copy has a verified target receipt. Returning to
// the default root removes the custom pointer strictly; other targets replace it atomically.
export function activateRelocatedDataRoot(app, root) {
  const resolved = path.resolve(root);
  const def = defaultDataRoot(app);
  if (resolved !== def) return setCustomDataRoot(app, resolved);
  ensurePlainDirectoryTree(def);
  writeRootMarker(def);
  if (!isValidDataRoot(def)) {
    throw new Error(
      "The verified Cata default data root is no longer valid.",
    );
  }
  try {
    unlinkSync(pointerPath(app));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return def;
}

// Resolve the active data root. Call BEFORE app.setPath("userData", ...).
// Precedence: CATALYST_DATA_ROOT env -> OS pointer -> default (catalyst_agent).
// Returns { root, source, warning }. `warning` is non-null when a configured custom
// root could not be honored (moved/offline/deleted) so the UI can prompt to relocate
// instead of silently starting fresh at the default.
export function resolveDataRoot(app, { environment = process.env } = {}) {
  const def = defaultDataRoot(app);

  const envRoot = (environment.CATALYST_DATA_ROOT || "").trim();
  if (envRoot) {
    if (!path.isAbsolute(envRoot)) throw environmentDataRootUnavailable();
    const resolved = path.resolve(envRoot);
    try {
      if (existsSync(resolved)) {
        const metadata = lstatSync(resolved);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
          throw environmentDataRootUnavailable();
        }
      }
      ensurePlainDirectoryTree(resolved);
    } catch (error) {
      if (error?.code === "data_root_recovery_required") throw error;
      throw environmentDataRootUnavailable();
    }
    writeRootMarker(resolved);
    if (!isValidDataRoot(resolved)) throw environmentDataRootUnavailable();
    return { root: resolved, source: "env", warning: null };
  }

  const pointer = readPointer(app);
  const pointed = pointer.root;
  if (pointed) {
    try {
      ensurePlainDirectoryTree(pointed);
    } catch {
      return {
        root: def,
        source: "default-fallback",
        warning: { kind: "pointer-unresolved", target: pointed },
      };
    }
    if (isValidDataRoot(pointed)) {
      writeRootMarker(pointed);
      return { root: pointed, source: "pointer", warning: null };
    }
    // Pointer exists but its target is gone/unrecognizable (moved dir, unplugged drive,
    // deleted data). Fall back to default but surface the intended location so the user
    // can re-point or explicitly start fresh — never silently create empty data there.
    return {
      root: def,
      source: "default-fallback",
      warning: { kind: "pointer-unresolved", target: pointed },
    };
  }

  if (pointer.warning) {
    return {
      root: def,
      source: "default-fallback",
      warning: pointer.warning,
    };
  }

  if (existsSync(def)) {
    try {
      const metadata = lstatSync(def);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        return {
          root: def,
          source: "default-fallback",
          warning: { kind: "default-root-unavailable" },
        };
      }
    } catch (error) {
      // error-policy: best-effort default-root diagnostics accompany recovery-only startup
      recordElectronBestEffortFailure("data-root.default.read", error);
      return {
        root: def,
        source: "default-fallback",
        warning: { kind: "default-root-unavailable" },
      };
    }
  }
  try {
    ensurePlainDirectoryTree(def);
    writeRootMarker(def);
  } catch {
    return {
      root: def,
      source: "default-fallback",
      warning: { kind: "default-root-unavailable" },
    };
  }
  return isValidDataRoot(def)
    ? { root: def, source: "default", warning: null }
    : {
        root: def,
        source: "default-fallback",
        warning: { kind: "default-root-unavailable" },
      };
}

// The selected customer root belongs to Electron Main, not the Windows launcher. Probe the same
// SQLite file shapes the Local Backend needs before any durable writer or service is opened.
export function preflightResolvedDataRoot(
  resolution,
  { randomId = randomUUID, readFreeBytes = availableBytes } = {},
) {
  if (
    !resolution
    || typeof resolution.root !== "string"
    || !path.isAbsolute(resolution.root)
  ) {
    throw dataRootUnavailable();
  }
  if (resolution.source === "default-fallback") return { diskSpace: "unknown" };
  let root = path.resolve(resolution.root);
  const created = [];
  try {
    ensurePlainDirectoryTree(root);
    root = realpathSync(root);
    assertPlainDirectoryTree(root);
    const nonce = randomId().replaceAll("-", "");
    if (!/^[a-f0-9]{32}$/u.test(nonce))
      throw new Error("invalid probe identity");
    const stem = path.join(root, `.catalyst-data-root-probe-${nonce}.sqlite3`);
    for (const candidate of [stem, `${stem}-wal`, `${stem}-shm`]) {
      const descriptor = openSync(candidate, "wx+", 0o600);
      created.push(candidate);
      try {
        writeSync(descriptor, "catalyst-data-root-probe\n");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    }
    for (const candidate of created.splice(0).reverse()) unlinkSync(candidate);
    assertPlainDirectoryTree(root);
  } catch {
    for (const candidate of created.reverse()) {
      try {
        unlinkSync(candidate);
      } catch {
        /* best-effort cleanup of owned probe */
      }
    }
    throw dataRootUnavailable();
  }
  const freeBytes = readFreeBytes(root);
  if (typeof freeBytes === "bigint" && freeBytes < BLOCKING_FREE_BYTES) {
    const error = new Error(
      "The Cata data root has insufficient free space.",
    );
    error.code = "disk_space_low";
    error.supportCode = "CAT-DISK-SPACE-LOW";
    throw error;
  }
  return {
    diskSpace:
      typeof freeBytes !== "bigint"
        ? "unknown"
        : freeBytes < WARNING_FREE_BYTES
          ? "warning"
          : "healthy",
  };
}

function availableBytes(root) {
  try {
    const fileSystem = statfsSync(root, { bigint: true });
    return fileSystem.bavail * fileSystem.bsize;
  } catch {
    return null;
  }
}

function assertPlainDirectoryTree(root) {
  const ancestors = [];
  let candidate = path.resolve(root);
  while (true) {
    ancestors.push(candidate);
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  for (const candidate of ancestors.reverse()) {
    const metadata = lstatSync(candidate);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error(
        "The Cata data root contains an unsafe directory boundary.",
      );
    }
  }
}

function ensurePlainDirectoryTree(root) {
  const ancestors = [];
  let candidate = path.resolve(root);
  while (true) {
    ancestors.push(candidate);
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  for (const directory of ancestors.reverse()) {
    try {
      const metadata = lstatSync(directory);
      if (metadata.isSymbolicLink() && isTrustedSystemRootAlias(directory)) {
        continue;
      }
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("The Cata data root contains an unsafe directory boundary.");
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (createError) {
        // Two launches may resolve the same new root concurrently before Electron owns the
        // userData-scoped instance lock. EEXIST is safe only after the boundary is revalidated.
        if (createError?.code !== "EEXIST") throw createError;
      }
      const metadata = lstatSync(directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("The Cata data root contains an unsafe directory boundary.");
      }
    }
  }
}

function isTrustedSystemRootAlias(directory) {
  // macOS exposes root-owned /var and /tmp as aliases into /private. Reject every symlink below
  // that immutable system boundary, including any user-controlled ancestor of the data root.
  return (
    process.platform !== "win32"
    && path.dirname(directory) === path.parse(directory).root
    && (directory === "/var" || directory === "/tmp")
  );
}

function dataRootUnavailable() {
  const error = new Error(
    "The Cata data root is unavailable for durable storage.",
  );
  error.code = "data_root_unavailable";
  error.supportCode = "CAT-DATA-ROOT-UNAVAILABLE";
  return error;
}

function environmentDataRootUnavailable() {
  const error = new Error("The Cata environment data root is unavailable.");
  error.code = "data_root_recovery_required";
  error.supportCode = "data_root_recovery_required";
  return error;
}

// A fallback root is suitable only for a recovery shell. Starting Local Backend there would
// project an empty history and turn a missing/offline customer root into an apparent new user.
export function assertDataRootReadyForBusiness(resolution) {
  if (resolution?.source !== "default-fallback") return resolution;
  const error = new Error(
    "The configured Cata data location is unavailable.",
  );
  error.code = "data_root_recovery_required";
  error.supportCode = "data_root_recovery_required";
  error.dataRootWarning = resolution.warning ?? null;
  throw error;
}
