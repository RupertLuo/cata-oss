import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

const SHA256 = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const RESERVED_ASSET = /^desktop-release-(?:expected|manifest|assets-[a-z0-9-]+)\.json$/u;

export function expectedDesktopRelease({
  version,
  tag,
  commit,
  runtimeLockDigest,
  releaseStatus = "cross-platform-complete",
}) {
  if (!VERSION.test(version ?? "") || tag !== `desktop-v${version}`
    || !COMMIT.test(commit ?? "") || !SHA256.test(runtimeLockDigest ?? "")
    || !["windows-complete", "cross-platform-complete"].includes(releaseStatus)) {
    throw new Error("Desktop release identity is invalid.");
  }
  const windowsUpdater = [
    `Cata-${version}-x64-setup.exe`,
    `Cata-${version}-x64-setup.exe.blockmap`,
    "latest.yml",
  ];
  const windowsEvidence = [
    "windows-authenticode-report.json",
    "desktop-build-provenance.json",
    "windows-install-verifier-result.json",
  ];
  const macosUpdater = [
    `Cata-${version}-arm64.zip`,
    `Cata-${version}-arm64.zip.blockmap`,
    "latest-mac.yml",
  ];
  const macosEvidence = ["macos-signing-notarization-report.json"];
  const platforms = {
    "windows-x64": {
      assets: [...windowsUpdater, ...windowsEvidence],
      updater: windowsUpdater,
      evidence: windowsEvidence,
      inventory: "desktop-release-assets-windows-x64.json",
    },
  };
  if (releaseStatus === "cross-platform-complete") {
    platforms["darwin-arm64"] = {
      assets: [
        `Cata-${version}-arm64.dmg`,
        ...macosUpdater,
        ...macosEvidence,
      ],
      updater: macosUpdater,
      evidence: macosEvidence,
      inventory: "desktop-release-assets-darwin-arm64.json",
    };
  }
  return {
    schemaVersion: 1,
    releaseStatus,
    version,
    tag,
    commit,
    runtimeLockDigest,
    platforms,
  };
}

export function validateWindowsInstallVerifierResult(result, expected) {
  const fields = [
    "code",
    "completedAt",
    "installerSha256",
    "phase",
    "requestId",
    "schemaVersion",
    "sourceCommit",
    "startedAt",
    "status",
    "version",
  ];
  const startedAt = Date.parse(result?.startedAt ?? "");
  const completedAt = Date.parse(result?.completedAt ?? "");
  if (
    !result
    || typeof result !== "object"
    || Array.isArray(result)
    || Object.keys(result).sort().join("\0") !== fields.sort().join("\0")
    || result.schemaVersion !== 2
    || result.status !== "success"
    || result.code !== "CAT-INSTALL-VERIFY-OK"
    || result.phase !== "completed"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      result.requestId ?? "",
    )
    || !Number.isFinite(startedAt)
    || !Number.isFinite(completedAt)
    || completedAt < startedAt
    || !SHA256.test(expected?.installerSha256 ?? "")
    || !VERSION.test(expected?.version ?? "")
    || !COMMIT.test(expected?.sourceCommit ?? "")
    || result.installerSha256 !== expected.installerSha256
    || result.version !== expected.version
    || result.sourceCommit !== expected.sourceCommit
  ) {
    throw new Error("Windows elevated install-verifier result is invalid.");
  }
  return result;
}

export async function hashReleaseAssets({ root, names }) {
  if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length) {
    throw new Error("Desktop release asset names must be a unique non-empty array.");
  }
  const absoluteRoot = path.resolve(root);
  const records = [];
  for (const name of [...names].sort((left, right) => left.localeCompare(right))) {
    if (typeof name !== "string" || path.basename(name) !== name || name === "." || name === "..") {
      throw new Error("Desktop release asset name is invalid.");
    }
    const file = path.join(absoluteRoot, name);
    let metadata;
    try {
      metadata = await lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`Missing release asset: ${name}.`);
      throw error;
    }
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0) {
      throw new Error(`Release asset is not a regular non-empty file: ${name}.`);
    }
    records.push({ name, length: metadata.size, ...(await hashFile(file)) });
  }
  return records;
}

export function createPlatformReleaseInventory({ expected, platform, assets }) {
  if (expected?.schemaVersion !== 1 || !expected.platforms?.[platform]
    || !Array.isArray(assets) || assets.some((asset) => !validExpectedAsset(asset))) {
    throw new Error("Desktop platform release inventory is invalid.");
  }
  return {
    schemaVersion: 1,
    platform,
    version: expected.version,
    tag: expected.tag,
    commit: expected.commit,
    runtimeLockDigest: expected.runtimeLockDigest,
    assets,
  };
}

export function reconcileReleaseAssets({ expected, remoteAssets }) {
  if (!Array.isArray(expected) || expected.some((asset) => !validExpectedAsset(asset))
    || new Set(expected.map(({ name }) => name)).size !== expected.length
    || !Array.isArray(remoteAssets)) {
    throw new Error("Release asset reconciliation input is invalid.");
  }
  const expectedByName = new Map(expected.map((asset) => [asset.name, asset]));
  const remoteByName = new Map();
  for (const remote of remoteAssets) {
    if (!remote || typeof remote.name !== "string" || remoteByName.has(remote.name)) {
      throw new Error("Remote release asset inventory is invalid.");
    }
    remoteByName.set(remote.name, remote);
    if (RESERVED_ASSET.test(remote.name) && !expectedByName.has(remote.name)) {
      throw new Error(`Unexpected reserved release asset: ${remote.name}.`);
    }
  }
  const upload = [];
  const reused = [];
  for (const asset of expected) {
    const remote = remoteByName.get(asset.name);
    if (!remote) {
      upload.push(asset);
      continue;
    }
    if (remote.size !== asset.length || remote.digest !== `sha256:${asset.sha256}`) {
      throw new Error(`Existing release asset does not match immutable bytes: ${asset.name}.`);
    }
    reused.push(asset);
  }
  return { upload, reused };
}

function validExpectedAsset(asset) {
  return asset && typeof asset === "object" && !Array.isArray(asset)
    && typeof asset.name === "string" && path.basename(asset.name) === asset.name
    && Number.isSafeInteger(asset.length) && asset.length > 0
    && SHA256.test(asset.sha256 ?? "")
    && (asset.sha512 === undefined || /^[A-Za-z0-9+/]{86}==$/u.test(asset.sha512));
}

async function hashFile(file) {
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return { sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
}
