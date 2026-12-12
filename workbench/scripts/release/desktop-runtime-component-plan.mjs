const SHA256 = /^[0-9a-f]{64}$/u;
const COMPONENTS = new Map([
  ["darwin-arm64", new Set(["funasr"])],
  ["windows-x64", new Set(["funasr"])],
]);

export function planDesktopRuntimeComponents({ platform, desired, activeLock }) {
  const expected = COMPONENTS.get(platform);
  if (!expected) throw new Error("desktop Runtime planning platform is unsupported");
  validateDesired(desired, platform, expected);
  const active = activeProvenance(activeLock, platform, expected);
  const components = [...desired.components]
    .sort((left, right) => left.name.localeCompare(right.name, "en"))
    .map((wanted) => {
      const current = active.get(wanted.name);
      const reusable = current?.inputFingerprint === wanted.fingerprint
        && current?.sourceIdentity === wanted.sourceIdentity;
      return {
        name: wanted.name,
        fingerprint: wanted.fingerprint,
        decision: reusable ? "reuse" : "build",
        activeContentId: reusable ? current.contentId : null,
      };
    });
  return { schemaVersion: 2, platform, components };
}

function validateDesired(desired, platform, expected) {
  if (!hasExactFields(desired, ["schemaVersion", "platform", "components"])
    || desired.schemaVersion !== 2
    || desired.platform !== platform
    || !Array.isArray(desired.components)) {
    throw new Error("desktop Runtime desired component set is invalid");
  }
  const names = desired.components.map(({ name }) => name);
  if (names.length !== expected.size || new Set(names).size !== expected.size
    || names.some((name) => !expected.has(name))) {
    throw new Error("desktop Runtime desired component set is invalid");
  }
  for (const component of desired.components) {
    if (!hasExactFields(component, ["name", "fingerprint", "sourceIdentity"])
      || !SHA256.test(component.fingerprint ?? "")
      || !SHA256.test(component.sourceIdentity ?? "")) {
      throw new Error("desktop Runtime desired component set is invalid");
    }
  }
}

function activeProvenance(activeLock, platform, expected) {
  const result = new Map();
  if (!hasExactFields(activeLock, ["schemaVersion", "platform", "components"])
    || activeLock.schemaVersion !== 2
    || activeLock.platform !== platform
    || !Array.isArray(activeLock.components)) return result;
  const duplicates = new Set();
  for (const component of activeLock.components) {
    if (!hasExactFields(component, [
      "name", "contentId", "inputFingerprint", "sourceIdentity",
    ]) || !expected.has(component.name)
      || !SHA256.test(component.contentId ?? "")
      || !SHA256.test(component.inputFingerprint ?? "")
      || !SHA256.test(component.sourceIdentity ?? "")) continue;
    if (result.has(component.name)) duplicates.add(component.name);
    else result.set(component.name, component);
  }
  for (const name of duplicates) result.delete(name);
  return result;
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}
