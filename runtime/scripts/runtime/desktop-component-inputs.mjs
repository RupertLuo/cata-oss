import { createHash } from "node:crypto";

const PLATFORM_COMPONENTS = new Map([
  ["darwin-arm64", ["funasr", "node", "pandoc", "python"]],
  ["darwin-x64", ["funasr", "node", "pandoc", "python"]],
  ["windows-x64", ["funasr", "node", "pandoc", "powershell", "python"]],
]);

function fail(message) {
  throw new Error(`desktop component input: ${message}`);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function canonicalJsonValue(value, location = "$") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail(`canonical JSON rejects ${location}`);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => canonicalJsonValue(entry, `${location}[${index}]`));
  }
  if (!isPlainObject(value)) fail(`canonical JSON rejects ${location}`);
  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) fail(`canonical JSON rejects ${location}.${key}`);
    result[key] = canonicalJsonValue(value[key], `${location}.${key}`);
  }
  return result;
}

function componentValue(collection, component, label) {
  if (!isPlainObject(collection) || !Object.hasOwn(collection, component)) {
    fail(`${label}.${component} is required`);
  }
  return collection[component];
}

export function desktopComponentNames(platform) {
  const components = PLATFORM_COMPONENTS.get(platform);
  if (!components) fail(`unsupported desktop platform: ${platform}`);
  return [...components];
}

export function componentInputDocument({
  platform,
  component,
  lockedSources,
  scriptDigests,
  toolchain,
  signingPolicy,
  archivePolicy,
}) {
  if (!desktopComponentNames(platform).includes(component)) {
    fail(`component ${component} is not available on ${platform}`);
  }
  const document = {
    archivePolicy: componentValue(archivePolicy, component, "archivePolicy"),
    component,
    lockedSource: componentValue(lockedSources, component, "lockedSources"),
    platform,
    schemaVersion: 1,
    scriptDigests: componentValue(scriptDigests, component, "scriptDigests"),
    signingPolicy: componentValue(signingPolicy, component, "signingPolicy"),
    toolchain: componentValue(toolchain, component, "toolchain"),
  };
  return canonicalJsonValue(document);
}

export function componentFingerprint(document) {
  const canonical = JSON.stringify(canonicalJsonValue(document));
  return createHash("sha256")
    .update("catalyst-desktop-component-input-v1\0", "utf8")
    .update(canonical, "utf8")
    .digest("hex");
}
