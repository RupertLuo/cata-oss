import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const CONTROL_DIRECTORY = "startup-control";
const VERSION_MARKER = "renderer-cache-version-v1.json";
const MAX_MARKER_BYTES = 1_024;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;

export async function invalidateRendererCacheForVersionChange({
  electronSession,
  userDataPath,
  appVersion,
} = {}) {
  if (
    !SAFE_VERSION.test(appVersion ?? "")
    || typeof electronSession?.clearCache !== "function"
    || typeof electronSession?.clearStorageData !== "function"
    || typeof userDataPath !== "string"
    || !path.isAbsolute(userDataPath)
  ) {
    throw new TypeError("Renderer cache recovery configuration is invalid.");
  }
  const directory = verifiedControlDirectory(userDataPath);
  const marker = path.join(directory, VERSION_MARKER);
  const previous = readVersionMarker(marker);
  if (previous !== appVersion) {
    await electronSession.clearCache();
    await electronSession.clearStorageData({
      storages: ["serviceworkers", "cachestorage"],
    });
  }
  if (previous !== appVersion) writeVersionMarker(marker, appVersion);
  return previous === appVersion ? "current" : "cleared";
}

export async function prepareRendererCacheForStartup({
  timeoutMs = 10_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onDegraded = () => undefined,
  ...options
} = {}) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimer(
      () => reject(new Error("Renderer cache preparation timed out.")),
      timeoutMs,
    );
    timer?.unref?.();
  });
  try {
    return await Promise.race([
      invalidateRendererCacheForVersionChange(options),
      timeout,
    ]);
  } catch (error) {
    try {
      onDegraded(error);
    } catch {
      /* diagnostics cannot block the renderer */
    }
    return "degraded";
  } finally {
    clearTimer(timer);
  }
}

function verifiedControlDirectory(userDataPath) {
  const root = lstatSync(userDataPath);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("Renderer cache recovery root is unsafe.");
  }
  const directory = path.join(userDataPath, CONTROL_DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("Renderer cache recovery directory is unsafe.");
  }
  return directory;
}

function readVersionMarker(marker) {
  if (!existsSync(marker)) return null;
  const metadata = lstatSync(marker);
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.size < 2
    || metadata.size > MAX_MARKER_BYTES
  ) {
    throw new Error("Renderer cache version marker is unsafe.");
  }
  const value = JSON.parse(readFileSync(marker, "utf8"));
  if (
    value?.schemaVersion !== 1
    || !SAFE_VERSION.test(value?.appVersion ?? "")
  ) {
    throw new Error("Renderer cache version marker is invalid.");
  }
  return value.appVersion;
}

function writeVersionMarker(marker, appVersion) {
  const staging = `${marker}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      staging,
      `${JSON.stringify({ schemaVersion: 1, appVersion })}\n`,
      {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      },
    );
    renameSync(staging, marker);
  } catch (error) {
    try {
      unlinkSync(staging);
    } catch {
      /* cleanup only the owned staging file */
    }
    throw error;
  }
}
