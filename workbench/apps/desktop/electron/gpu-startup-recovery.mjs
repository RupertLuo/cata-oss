import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

export const GPU_RECOVERY_TTL_MS = 24 * 60 * 60 * 1_000;
const CONTROL_DIRECTORY = "startup-control";
const GPU_DIRECTORY = "gpu-recovery-v1";
const MAX_MARKER_BYTES = 1_024;
const MAX_RETAINED_MARKERS = 8;
const MARKER_PATTERN = /^gpu-crash-([0-9]{1,16})-([a-f0-9]{32})\.json$/u;
const GPU_FAILURE_REASONS = new Set(["abnormal-exit", "crashed", "oom"]);

export function isGpuProcessCrash(details) {
  return details?.type === "GPU" && GPU_FAILURE_REASONS.has(details?.reason);
}

export function applyGpuStartupFallback({
  app,
  userDataPath,
  now = Date.now,
} = {}) {
  if (typeof app?.disableHardwareAcceleration !== "function") return false;
  const marker = readNewestMarker(userDataPath);
  const currentTime = now();
  if (
    !marker
    || marker.crashedAt > currentTime
    || currentTime - marker.crashedAt > GPU_RECOVERY_TTL_MS
  )
    return false;
  app.disableHardwareAcceleration();
  // The state means exactly "next launch". A later GPU crash records a fresh immutable marker.
  try {
    unlinkSync(marker.path);
  } catch {
    /* safe mode still applies for this launch */
  }
  return true;
}

export function recordGpuCrash({ userDataPath, now = Date.now } = {}) {
  try {
    const directory = verifiedControlDirectory(userDataPath);
    const crashedAt = now();
    if (!Number.isSafeInteger(crashedAt) || crashedAt < 0) return false;
    const suffix = randomUUID().replaceAll("-", "");
    const marker = path.join(
      directory,
      `gpu-crash-${crashedAt}-${suffix}.json`,
    );
    writeFileSync(
      marker,
      `${JSON.stringify({ schemaVersion: 1, crashedAt })}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    pruneOldMarkers(directory);
    return true;
  } catch {
    return false;
  }
}

function readNewestMarker(userDataPath) {
  try {
    const directory = verifiedControlDirectory(userDataPath);
    const candidates = markerCandidates(directory);
    for (const candidate of candidates) {
      const marker = path.join(directory, candidate.name);
      const metadata = lstatSync(marker);
      if (
        !metadata.isFile()
        || metadata.isSymbolicLink()
        || metadata.nlink !== 1
        || metadata.size < 2
        || metadata.size > MAX_MARKER_BYTES
      )
        continue;
      const value = JSON.parse(readFileSync(marker, "utf8"));
      if (
        value?.schemaVersion === 1
        && value?.crashedAt === candidate.crashedAt
      ) {
        return { crashedAt: candidate.crashedAt, path: marker };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function pruneOldMarkers(directory) {
  for (const candidate of markerCandidates(directory).slice(
    MAX_RETAINED_MARKERS,
  )) {
    const marker = path.join(directory, candidate.name);
    try {
      const metadata = lstatSync(marker);
      if (
        metadata.isFile()
        && !metadata.isSymbolicLink()
        && metadata.nlink === 1
      ) {
        unlinkSync(marker);
      }
    } catch {
      // error-policy: bounded cleanup cannot invalidate the newly recorded control state
    }
  }
}

function markerCandidates(directory) {
  return readdirSync(directory)
    .flatMap((name) => {
      const match = MARKER_PATTERN.exec(name);
      if (!match) return [];
      const crashedAt = Number(match[1]);
      return Number.isSafeInteger(crashedAt) ? [{ crashedAt, name }] : [];
    })
    .sort((left, right) => right.crashedAt - left.crashedAt);
}

function verifiedControlDirectory(userDataPath) {
  if (typeof userDataPath !== "string" || !path.isAbsolute(userDataPath)) {
    throw new TypeError("GPU recovery requires an absolute user-data path.");
  }
  const rootMetadata = lstatSync(userDataPath);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error("GPU recovery user-data root is unsafe.");
  }
  let canonicalParent = realpathSync(userDataPath);
  let directory = userDataPath;
  for (const segment of [CONTROL_DIRECTORY, GPU_DIRECTORY]) {
    directory = path.join(directory, segment);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const metadata = lstatSync(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("GPU recovery control directory is unsafe.");
    }
    const canonicalDirectory = realpathSync(directory);
    if (path.dirname(canonicalDirectory) !== canonicalParent) {
      throw new Error("GPU recovery control directory escaped the data root.");
    }
    canonicalParent = canonicalDirectory;
  }
  return canonicalParent;
}
