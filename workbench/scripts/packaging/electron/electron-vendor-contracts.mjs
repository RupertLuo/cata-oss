import { runtimePlatform } from "../../runtime-release-lock.mjs";
import { validatePublishedDesktopRuntimeLock } from "../../release/desktop-runtime-oss.mjs";

const SHA256 = /^[0-9a-f]{64}$/u;

export function selectDesktopRuntimeLock(
  lock,
  expectedPlatform,
) {
  try {
    validatePublishedDesktopRuntimeLock(lock, { requiredPlatforms: [expectedPlatform] });
  } catch {
    throw new Error("Published desktop Runtime lock does not match the formal build platform.");
  }
  const selected = lock?.platforms?.[expectedPlatform];
  const expectedNames = ["funasr"];
  if (![2, 3].includes(lock?.schemaVersion) || lock.published !== true || !selected
    || (lock.schemaVersion === 2 && !SHA256.test(selected.manifestDigest ?? ""))
    || (lock.schemaVersion === 3 && "manifestDigest" in selected)
    || !Array.isArray(selected.components)
      || selected.components.map(({ name }) => name).sort().join("\0")
        !== [...expectedNames].sort().join("\0")) {
    throw new Error("Published desktop Runtime lock does not match the formal build platform.");
  }
  for (const component of selected.components) {
    if (!SHA256.test(component.contentId ?? "")
      || component.manifestSha256 !== component.contentId
      || !SHA256.test(component.sha256 ?? "")
      || !Number.isSafeInteger(component.length) || component.length <= 0
      || !Number.isSafeInteger(component.fileCount) || component.fileCount <= 0
      || !Number.isSafeInteger(component.unpackedLength) || component.unpackedLength <= 0) {
      throw new Error("Published desktop Runtime component lock is invalid.");
    }
  }
  return selected;
}

export function validateProductionRuntimeStageManifest(
  value,
  runtime,
  skills,
  expectedPlatform,
) {
  const identity = runtimePlatform(runtime, expectedPlatform);
  if (
    value?.schemaVersion !== 1
    || value.platform !== expectedPlatform
    || value.runtimeVersion !== identity.runtimeVersion
    || value.skillReleaseId !== skills.releaseId
    || value.privateProtocolVersion !== identity.privateProtocolVersion
    || value.protocolSchemaDigest !== identity.protocolSchemaDigest
    || !SHA256.test(value.runtimeContentId ?? "")
    || !SHA256.test(value.skillContentId ?? "")
  ) throw new Error("Prepared Runtime does not match the Electron release locks.");
}
