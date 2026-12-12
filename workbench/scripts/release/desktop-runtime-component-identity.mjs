import { createHash } from "node:crypto";

const SHA256 = /^[0-9a-f]{64}$/u;
const ASCII = /^[\u0000-\u007f]*$/u;

export const DESKTOP_RUNTIME_TOOL_ROLES = Object.freeze({
  identity: Object.freeze([
    "component-matrix", "component-planner", "identity-contract", "input-generator", "planner-cli",
  ]),
  materializer: Object.freeze([
    "dependency-lock", "funasr-release-policy", "materialize-wrapper", "package-manifest",
  ]),
  packager: Object.freeze([
    "dependency-lock", "package-manifest", "package-wrapper", "zip-packager",
  ]),
  publisher: Object.freeze([
    "activation-policy", "dependency-lock", "fragment-finalizer", "oss-contract",
    "oss-implementation", "package-manifest", "publish-coordinator", "workflow-contract",
  ]),
  stager: Object.freeze(["component-stager"]),
  verifier: Object.freeze(["data-only-verifier", "evidence-wrapper"]),
});

export function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(
      (key) => [key, canonicalJsonValue(value[key])],
    ));
  }
  return value;
}

export function componentInputFingerprint(document) {
  validateComponentInputDocument(document);
  return domainDigest("catalyst-desktop-component-input-v2\0", document);
}

export function componentSourceIdentity(lockedSource) {
  if (!lockedSource || typeof lockedSource !== "object" || Array.isArray(lockedSource)) {
    throw new Error("desktop Runtime component source identity is invalid");
  }
  return domainDigest("catalyst-desktop-component-source-v2\0", lockedSource);
}

export function validateComponentInputDocument(document) {
  if (!hasExactFields(document, [
    "schemaVersion", "platform", "component", "lockedSource", "toolManifest", "toolchain",
    "signingPolicy", "archivePolicy",
  ]) || document.schemaVersion !== 2
    || !new Set(["darwin-arm64", "windows-x64"]).has(document.platform)
    || document.component !== "funasr"
    || !validLockedSource(document.lockedSource, document.platform)
    || !validToolManifest(document.toolManifest)
    || !hasExactFields(document.toolchain, ["node", "python", "target"])
    || document.toolchain.node !== "24.14.0" || document.toolchain.python !== "3.12.13"
    || document.toolchain.target !== document.platform
    || !hasExactFields(document.signingPolicy, ["executableContent", "scheme"])
    || document.signingPolicy.executableContent !== false || document.signingPolicy.scheme !== "none"
    || !hasExactFields(document.archivePolicy, [
      "compression", "format", "memberOrder", "timestamp",
    ]) || document.archivePolicy.compression !== "deflate-6"
    || document.archivePolicy.format !== "zip"
    || document.archivePolicy.memberOrder !== "utf8-bytewise"
    || document.archivePolicy.timestamp !== "2026-01-01T00:00:00Z"
    || !portableCanonicalJson(document)) {
    throw new Error("desktop Runtime component input document is invalid");
  }
  return document;
}

function validToolManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
  const groups = Object.keys(DESKTOP_RUNTIME_TOOL_ROLES);
  if (!hasExactFields(manifest, groups)) return false;
  return groups.every((group) => {
    const tools = manifest[group];
    return hasExactFields(tools, DESKTOP_RUNTIME_TOOL_ROLES[group])
      && Object.values(tools).every((digest) => SHA256.test(digest));
  });
}

function validLockedSource(source, platform) {
  const fields = [
    "releaseTag", "version", "sourceCommit", "packageRoot", "sourceRevision", "archive",
    "manifest", "payload", ...(platform === "windows-x64" ? ["signature"] : []),
  ];
  if (!hasExactFields(source, fields) || source.payload !== "models-only"
    || ![source.releaseTag, source.version, source.packageRoot].every(
      (value) => typeof value === "string" && value.length > 0,
    ) || ![source.sourceCommit, source.sourceRevision].every(
      (value) => /^[0-9a-f]{40}$/u.test(value ?? ""),
    ) || !validLockedAsset(source.archive) || !validLockedAsset(source.manifest)) return false;
  return platform !== "windows-x64" || validLockedAsset(source.signature);
}

function validLockedAsset(asset) {
  return hasExactFields(asset, ["url", "name", "length", "sha256"])
    && typeof asset.url === "string" && asset.url.startsWith("https://")
    && typeof asset.name === "string" && asset.name.length > 0
    && Number.isSafeInteger(asset.length) && asset.length > 0
    && SHA256.test(asset.sha256 ?? "");
}

function portableCanonicalJson(value) {
  if (typeof value === "string") return ASCII.test(value);
  if (typeof value === "number") return Number.isSafeInteger(value) && !Object.is(value, -0);
  if (typeof value === "boolean" || value === null) return true;
  if (Array.isArray(value)) return value.every(portableCanonicalJson);
  return value && typeof value === "object"
    && Object.keys(value).every((key) => ASCII.test(key) && portableCanonicalJson(value[key]));
}

function domainDigest(domain, value) {
  return createHash("sha256")
    .update(domain, "utf8")
    .update(JSON.stringify(canonicalJsonValue(value)), "utf8")
    .digest("hex");
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}
