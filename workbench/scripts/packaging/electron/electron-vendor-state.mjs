import { runtimePlatform } from "../../runtime-release-lock.mjs";

export const ELECTRON_VENDOR_FULL_SCHEMA_VERSION = 2;
export const ELECTRON_VENDOR_SCHEMA_VERSION = 4;

export function platformConfig(value) {
  if (value === "darwin-arm64") return {
    rustTarget: "aarch64-apple-darwin",
    localBackendExecutable: "catalyst-core-service",
    agentRuntimeExecutable: "catalyst-app-server",
    funasrBinary: "funasr",
    funasrConfig: "config.json",
  };
  if (value === "windows-x64") return {
    rustTarget: "x86_64-pc-windows-msvc",
    localBackendExecutable: "catalyst-core-service.exe",
    agentRuntimeExecutable: "catalyst-app-server.exe",
    funasrBinary: "bin/catalyst-funasr.exe",
    funasrConfig: "config.json",
  };
  throw new Error(`Unsupported Electron platform: ${value}.`);
}

export function stableVendorPaths(config) {
  return {
    core: vendorPath("bin", config.localBackendExecutable),
    appServer: vendorPath("bin", config.agentRuntimeExecutable),
    privateSkillsRelease: "skills",
    funasrBinary: vendorPath("funasr", config.funasrBinary),
    funasrConfig: vendorPath("funasr", config.funasrConfig),
  };
}

export function vendorManifestMatches(
  active,
  runtime,
  skills,
  funasr,
  coreContentId,
  platform,
  options = {},
) {
  if (active?.schemaVersion === ELECTRON_VENDOR_FULL_SCHEMA_VERSION) {
    if (options.requireExternal) return false;
    let runtimeIdentity;
    try {
      runtimeIdentity = runtimePlatform(runtime, platform);
    } catch {
      return false;
    }
    if (
      active.platform !== platform
      || active.runtimeVersion !== runtimeIdentity.runtimeVersion
      || active.privateProtocolVersion !== runtimeIdentity.privateProtocolVersion
      || active.protocolSchemaDigest !== runtimeIdentity.protocolSchemaDigest
      || active.skillReleaseId !== skills.releaseId
      || active.funasrVersion !== funasr.version
      || active.funasrContentId !== funasr.contentId
    ) return false;
    return active.coreContentId === coreContentId
      && ["runtimeContentId", "skillContentId", "coreContentId", "funasrContentId"]
        .every((field) => /^[0-9a-f]{64}$/.test(active[field]));
  }
  const source = options.bundledSourceLock;
  const expectedComponents = options.componentContentIds;
  if (
    active?.schemaVersion !== ELECTRON_VENDOR_SCHEMA_VERSION
    || !hasExactFields(active, ["schemaVersion", "platform", "bundled", "external"])
    || !hasExactFields(active.bundled, [
      "sourceCommit", "codexRevision", "catalystPackageVersion",
      "privateSkillBundleFormat", "privateProtocolVersion", "protocolSchemaDigest",
      "coreContentId", "skillContentId", "skillReleaseId", "manifestPath",
      "manifestDigest", "paths",
    ])
    || !hasExactFields(active.bundled?.paths, ["core", "appServer", "privateSkillsRelease"])
    || !hasExactFields(active.external, [
      "lockRelativePath", "lockDigest", "componentSetId", "components",
    ])
    || active.platform !== platform
    || active.bundled?.sourceCommit !== source?.sourceCommit
    || active.bundled?.codexRevision !== source?.codexRevision
    || active.bundled?.catalystPackageVersion !== source?.catalystPackageVersion
    || active.bundled?.privateSkillBundleFormat !== source?.privateSkillBundleFormat
    || active.bundled?.privateProtocolVersion !== source?.privateProtocolVersion
    || active.bundled?.protocolSchemaDigest !== source?.protocolSchemaDigest
    || active.bundled?.coreContentId !== coreContentId
    || active.bundled?.skillContentId !== options.skillContentId
    || active.bundled?.skillReleaseId !== skills.releaseId
    || active.external?.lockDigest !== options.externalLockDigest
    || active.external?.componentSetId !== options.componentSetId
    || active.external?.lockRelativePath !== "desktop-runtime.lock.json"
    || !exactStringMap(active.external?.components, expectedComponents)
  ) return false;
  return [
    active.bundled.protocolSchemaDigest,
    active.bundled.coreContentId,
    active.bundled.skillContentId,
    active.bundled.manifestDigest,
    active.external.lockDigest,
    active.external.componentSetId,
    ...Object.values(active.external.components),
  ].every((value) => /^[0-9a-f]{64}$/.test(value))
    && /^[0-9a-f]{40}$/.test(active.bundled.sourceCommit)
    && /^[0-9a-f]{40}$/.test(active.bundled.codexRevision)
    && Number.isSafeInteger(active.bundled.privateSkillBundleFormat)
    && active.bundled.privateSkillBundleFormat > 0
    && Number.isSafeInteger(active.bundled.privateProtocolVersion)
    && active.bundled.privateProtocolVersion > 0;
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function exactStringMap(actual, expected) {
  if (!actual || !expected || Array.isArray(actual) || Array.isArray(expected)) return false;
  const actualEntries = Object.entries(actual).sort(([left], [right]) => left.localeCompare(right));
  const expectedEntries = Object.entries(expected).sort(([left], [right]) => left.localeCompare(right));
  return actualEntries.length === expectedEntries.length
    && actualEntries.every(([name, value], index) => (
      name === expectedEntries[index][0] && value === expectedEntries[index][1]
    ));
}

function vendorPath(...parts) {
  const segments = parts
    .flatMap((part) => String(part).replaceAll("\\", "/").split("/"))
    .filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error("Electron vendor layout contains an invalid path segment.");
  }
  return segments.join("/");
}
