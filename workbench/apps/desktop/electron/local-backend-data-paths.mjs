import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDevelopmentStorage } from "./development-storage.mjs";

// Keep this module beside the process owner: repository identity depends on this base URL.
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Fix the development data identity once; callers may seed it with a verified old Runtime. */
export async function resolveDevelopmentDataIdentity(appLocalDataDir, runtimeContentId) {
  if (!path.isAbsolute(appLocalDataDir) || typeof runtimeContentId !== "string"
    || !/^[0-9a-f]{64}$/.test(runtimeContentId)) {
    throw new Error("Electron development data identity input is invalid.");
  }
  await mkdir(appLocalDataDir, { recursive: true });
  const canonicalData = await realpath(appLocalDataDir);
  const worktreeId = createHash("sha256")
    .update(await realpath(REPO_ROOT))
    .digest("hex")
    .slice(0, 16);
  const markerPath = path.join(canonicalData, `.catalyst-development-data-${worktreeId}.json`);
  try {
    return await readDevelopmentDataIdentity(markerPath, worktreeId);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  try {
    await requireSafeInitialDevelopmentIdentity(canonicalData, worktreeId, runtimeContentId);
  } catch (historyError) {
    // Another initializer may have published its marker and created its home meanwhile.
    try {
      return await readDevelopmentDataIdentity(markerPath, worktreeId);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      throw historyError;
    }
  }

  // Publish complete bytes without replacing a competing initializer's marker.
  const temporary = `${markerPath}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, worktreeId, runtimeContentId })}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, markerPath);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(temporary);
  }
  return readDevelopmentDataIdentity(markerPath, worktreeId);
}

async function requireSafeInitialDevelopmentIdentity(canonicalData, worktreeId, runtimeContentId) {
  let directory = canonicalData;
  for (const part of ["codex-home", "development", worktreeId]) {
    directory = path.join(directory, part);
    let metadata;
    try {
      metadata = await lstat(directory);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("Electron existing development data directory is unsafe.");
    }
  }
  try {
    const selected = await lstat(path.join(directory, runtimeContentId));
    if (!selected.isDirectory() || selected.isSymbolicLink()) {
      throw new Error("Electron selected development data identity is unsafe.");
    }
    return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if ((await readdir(directory)).length !== 0) {
    throw new Error("Electron existing development history requires an explicitly selected existing Runtime identity.");
  }
}

async function readDevelopmentDataIdentity(markerPath, worktreeId) {
  const before = await lstat(markerPath);
  if (!before.isFile() || before.isSymbolicLink() || before.size > 1024) {
    throw new Error("Electron development data identity marker is unsafe.");
  }
  const handle = await open(markerPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error("Electron development data identity marker changed while opening.");
    }
    let marker;
    try {
      marker = JSON.parse(await handle.readFile("utf8"));
    } catch {
      throw new Error("Electron development data identity marker is invalid.");
    }
    if (!marker || Array.isArray(marker) || marker.schemaVersion !== 1
      || marker.worktreeId !== worktreeId || typeof marker.runtimeContentId !== "string"
      || !/^[0-9a-f]{64}$/.test(marker.runtimeContentId)
      || Object.keys(marker).sort().join(",") !== "runtimeContentId,schemaVersion,worktreeId") {
      throw new Error("Electron development data identity marker is invalid.");
    }
    return marker.runtimeContentId;
  } finally {
    await handle.close();
  }
}

export const LOCAL_STORE_RECOVERY_DOMAINS = Object.freeze([
  "automations",
  "meeting",
  "settings",
  "todos",
  "transferStation",
]);

export function localStoreRecoveryDomain(value) {
  const match = String(value).match(
    /(?:^|\n)CATALYST_LOCAL_STORE_RECOVERY_REQUIRED:([A-Za-z]+)(?:\n|$)/u,
  );
  return match && LOCAL_STORE_RECOVERY_DOMAINS.includes(match[1])
    ? match[1]
    : null;
}

export function usesProductionDataLayout(_development) {
  // Open-source edition uses a single unified data layout across dev and packaged builds
  // so developers can directly load existing local history without isolation wrappers.
  return true;
}

export function transferStationDataRoot(
  appLocalDataDir,
  codexHome,
  development,
) {
  const base = usesProductionDataLayout(development)
    ? appLocalDataDir
    : codexHome;
  if (!path.isAbsolute(base)) {
    throw new Error("Electron Transfer Station data root must be absolute.");
  }
  return path.join(base, "transfer-station-v1");
}

export async function isolatedCodexHome(
  appLocalDataDir,
  runtimeContentId,
  development,
) {
  if (!/^[0-9a-f]{64}$/.test(runtimeContentId)) {
    throw new Error("Electron Runtime content ID is invalid.");
  }

  await mkdir(appLocalDataDir, { recursive: true });
  const canonicalData = await realpath(appLocalDataDir);
  const home = usesProductionDataLayout(development)
    ? path.join(canonicalData, "runtime", "agent-home")
    : resolveDevelopmentStorage({ dataRoot: appLocalDataDir, worktreeRoot: REPO_ROOT, runtimeContentId }).home;
  await mkdir(home, { recursive: true, mode: 0o700 });
  const canonicalHome = await realpath(home);
  if (!canonicalHome.startsWith(`${canonicalData}${path.sep}`)) {
    throw new Error("Electron CODEX_HOME escaped app-local data.");
  }
  return canonicalHome;
}

export async function conversationWorkspaceRoot(
  appLocalDataDir,
  runtimeContentId,
  development,
) {
  if (!/^[0-9a-f]{64}$/.test(runtimeContentId)) {
    throw new Error("Electron Runtime content ID is invalid.");
  }
  await mkdir(appLocalDataDir, { recursive: true });
  const canonicalData = await realpath(appLocalDataDir);
  const root = usesProductionDataLayout(development)
    ? path.join(canonicalData, "cw")
    : resolveDevelopmentStorage({ dataRoot: appLocalDataDir, worktreeRoot: REPO_ROOT, runtimeContentId }).workspaceRoot;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(root);
  if (!canonicalRoot.startsWith(`${canonicalData}${path.sep}`)) {
    throw new Error(
      "Electron conversation workspace root escaped app-local data.",
    );
  }
  return canonicalRoot;
}

export async function pptProDataRoot(
  appLocalDataDir,
  runtimeContentId,
  development,
) {
  if (!/^[0-9a-f]{64}$/.test(runtimeContentId)) {
    throw new Error("Electron Runtime content ID is invalid.");
  }
  await mkdir(appLocalDataDir, { recursive: true });
  const canonicalData = await realpath(appLocalDataDir);
  const root = usesProductionDataLayout(development)
    ? path.join(canonicalData, "ppt-pro-v1")
    : resolveDevelopmentStorage({ dataRoot: appLocalDataDir, worktreeRoot: REPO_ROOT, runtimeContentId }).pptProRoot;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(root);
  if (!canonicalRoot.startsWith(`${canonicalData}${path.sep}`)) {
    throw new Error("Electron PPT Pro data root escaped app-local data.");
  }
  return canonicalRoot;
}

export async function describeLocalStoreRecovery({
  appLocalDataDir,
  vendor,
  development,
  domain,
}) {
  if (!LOCAL_STORE_RECOVERY_DOMAINS.includes(domain)) {
    throw new Error("Local store recovery domain is invalid.");
  }
  const dataRoot = path.resolve(appLocalDataDir);
  const jsonArtifacts = (name) => {
    const file = path.join(dataRoot, name);
    return [file, `${file}.previous`];
  };
  let artifacts;
  if (domain === "settings") artifacts = jsonArtifacts("settings-v1.json");
  else if (domain === "todos") artifacts = jsonArtifacts("todos-v1.json");
  else if (domain === "automations") {
    const database = path.join(dataRoot, "automations-v1.sqlite3");
    artifacts = [database, `${database}-wal`, `${database}-shm`, `${database}-journal`];
  } else {
    const codexHome = await isolatedCodexHome(
      dataRoot,
      vendor.runtimeContentId,
      development,
    );
    artifacts =
      domain === "meeting"
        ? [
            path.join(
              usesProductionDataLayout(development) ? dataRoot : codexHome,
              "meetings",
            ),
          ]
        : [transferStationDataRoot(dataRoot, codexHome, development)];
  }
  const existingArtifacts = [];
  for (const artifact of artifacts) {
    try {
      await lstat(artifact);
      existingArtifacts.push(artifact);
    } catch (error) {
      if (error?.code !== "ENOENT") existingArtifacts.push(artifact);
    }
  }
  return {
    domain,
    artifacts: existingArtifacts,
    quarantineRoot: path.join(dataRoot, ".quarantined-data"),
    diagnosticsRoot: path.join(dataRoot, "diagnostics", "observability-v1"),
    coreLog: path.join(dataRoot, "logs", "catalyst-core.log"),
  };
}
