const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const SHA40 = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const ASSET_PREFIX = "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/";
const PLATFORM_NAMES = new Set(["windows-x64", "darwin-arm64", "darwin-x64"]);
const LOCK_FIELDS = ["schemaVersion", "signingKeyId", "signingPublicKeyPem", "platforms"];
const PLATFORM_FIELDS = [
  "releaseTag",
  "runtimeVersion",
  "catalystPackageVersion",
  "codexRevision",
  "privateSkillBundleFormat",
  "privateProtocolVersion",
  "protocolSchemaDigest",
  "sourceCommit",
  "archive",
  "manifest",
  "signature",
];
const ASSET_FIELDS = ["url", "length", "sha256"];

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function validAsset(value) {
  return hasExactFields(value, ASSET_FIELDS)
    && typeof value.url === "string"
    && value.url.startsWith(ASSET_PREFIX)
    && Number.isSafeInteger(value.length)
    && value.length > 0
    && SHA256.test(value.sha256 ?? "");
}

function validPlatformIdentity(identity) {
  return hasExactFields(identity, PLATFORM_FIELDS)
    && identity.releaseTag === `runtime-v${identity.runtimeVersion}`
    && VERSION.test(identity.runtimeVersion ?? "")
    && VERSION.test(identity.catalystPackageVersion ?? "")
    && SHA40.test(identity.codexRevision ?? "")
    && Number.isSafeInteger(identity.privateSkillBundleFormat)
    && identity.privateSkillBundleFormat > 0
    && Number.isSafeInteger(identity.privateProtocolVersion)
    && identity.privateProtocolVersion > 0
    && SHA256.test(identity.protocolSchemaDigest ?? "")
    && SHA40.test(identity.sourceCommit ?? "")
    && validAsset(identity.archive)
    && validAsset(identity.manifest)
    && validAsset(identity.signature);
}

export function validateRuntimeLock(lock) {
  if (!hasExactFields(lock, LOCK_FIELDS) || lock.schemaVersion !== 3
    || typeof lock.signingKeyId !== "string" || lock.signingKeyId.length === 0
    || typeof lock.signingPublicKeyPem !== "string"
    || !lock.signingPublicKeyPem.includes("BEGIN PUBLIC KEY")
    || !lock.platforms || Array.isArray(lock.platforms)) {
    throw new Error("runtime lock schema is invalid");
  }
  const platforms = Object.entries(lock.platforms);
  if (platforms.length === 0 || platforms.some(([name, identity]) => (
    !PLATFORM_NAMES.has(name) || !validPlatformIdentity(identity)
  ))) {
    throw new Error("runtime platform identity is invalid");
  }
  return lock;
}

export function targetRuntimePlatform(platform, arch) {
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  throw new Error(`unsupported Runtime target: ${platform}/${arch}`);
}

export function runtimePlatform(lock, platform) {
  validateRuntimeLock(lock);
  if (!PLATFORM_NAMES.has(platform)) throw new Error("runtime platform is unsupported");
  const identity = lock.platforms[platform];
  if (!identity) throw new Error(`runtime platform is missing: ${platform}`);
  return identity;
}

export function assetSetContentId(assets) {
  if (!Array.isArray(assets) || assets.length === 0
    || assets.some((asset) => !Number.isSafeInteger(asset?.length) || asset.length <= 0
      || !SHA256.test(asset?.sha256 ?? ""))) {
    throw new Error("Runtime asset set is invalid");
  }
  const digest = createHash("sha256");
  digest.update("catalyst-dev-cache-content-v2\0");
  for (const asset of assets) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(asset.length));
    digest.update(length);
    digest.update(asset.sha256);
    digest.update(Buffer.from([0]));
  }
  return digest.digest("hex");
}

function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(value ?? "");
  if (!match) throw new Error("Runtime and Skill releases are incompatible");
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? null];
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === null) return 1;
  if (b[3] === null) return -1;
  return a[3].localeCompare(b[3], "en", { numeric: true });
}

export function assertRuntimeSkillCompatible(runtime, skills) {
  if (runtime.privateSkillBundleFormat !== skills.bundleFormatVersion
    || runtime.privateProtocolVersion < skills.minimumPrivateProtocolVersion
    || runtime.privateProtocolVersion > skills.maximumPrivateProtocolVersion
    || compareVersions(runtime.catalystPackageVersion, skills.minimumAppServerVersion) < 0
    || compareVersions(runtime.catalystPackageVersion, skills.maximumAppServerVersion) > 0) {
    throw new Error("Runtime and Skill releases are incompatible");
  }
}

function cliArguments(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!["--lock", "--platform"].includes(argument) || !argv[index + 1]) {
      throw new Error("usage: runtime-release-lock.mjs --lock PATH --platform PLATFORM");
    }
    result[argument.slice(2)] = argv[index + 1];
    index += 1;
  }
  if (!result.lock || !result.platform) {
    throw new Error("usage: runtime-release-lock.mjs --lock PATH --platform PLATFORM");
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = cliArguments(process.argv.slice(2));
    const lock = JSON.parse(readFileSync(path.resolve(options.lock), "utf8"));
    process.stdout.write(`${JSON.stringify(runtimePlatform(lock, options.platform))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "runtime lock validation failed"}\n`);
    process.exitCode = 1;
  }
}
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
