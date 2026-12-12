import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateDesktopBundledSourceLock } from "./desktop-bundled-source-lock.mjs";
import { validatePublishedDesktopRuntimeLock } from "./desktop-runtime-oss.mjs";

const RELEASE_STATUSES = new Set(["windows-complete", "cross-platform-complete"]);
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const SHA40 = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

function fail(code) {
  throw new Error(code);
}

function requiredString(value, code, pattern) {
  if (typeof value !== "string" || value.length === 0 || (pattern && !pattern.test(value))) {
    fail(code);
  }
  return value;
}

function requiredInteger(value, code) {
  if (!Number.isSafeInteger(value) || value < 0) fail(code);
  return value;
}

function platformNames(value, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code);
  const names = Object.keys(value).sort();
  if (names.length === 0 || names.some((name) => !/^[a-z0-9]+-[a-z0-9]+$/u.test(name))) fail(code);
  return names;
}

function readJson(root, relativePath, code) {
  let text;
  try {
    text = readFileSync(path.join(root, relativePath), "utf8");
  } catch {
    fail(`${code}_missing`);
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${code}_invalid`);
    return value;
  } catch (error) {
    if (error instanceof Error && error.message === `${code}_invalid`) throw error;
    fail(`${code}_invalid`);
  }
}

export function validateReleaseIdentity({ tag, version, releaseStatus }) {
  const checkedVersion = requiredString(version, "desktop_version_invalid", VERSION);
  if (tag !== `desktop-v${checkedVersion}`) fail("tag_version_mismatch");
  if (!RELEASE_STATUSES.has(releaseStatus)) fail("release_status_invalid");
  return { tag, version: checkedVersion, releaseStatus };
}

function bundledSourceIdentity(lock) {
  let selected;
  try {
    selected = validateDesktopBundledSourceLock(lock);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "bundled_source_lock_invalid");
  }
  return {
    catalystPackageVersion: requiredString(
      selected.catalystPackageVersion,
      "catalyst_package_version_invalid",
      VERSION,
    ),
    codexRevision: requiredString(selected.codexRevision, "codex_revision_invalid", SHA40),
    sourceCommit: requiredString(selected.sourceCommit, "source_commit_invalid", SHA40),
    privateSkillBundleFormat: requiredInteger(
      selected.privateSkillBundleFormat,
      "runtime_skill_bundle_format_invalid",
    ),
    privateProtocolVersion: requiredInteger(
      selected.privateProtocolVersion,
      "runtime_protocol_version_invalid",
    ),
    protocolSchemaDigest: requiredString(
      selected.protocolSchemaDigest,
      "runtime_protocol_digest_invalid",
      SHA256,
    ),
  };
}

function skillIdentity(lock) {
  // Schema 2 is what update-release-locks.mjs has written since Skill Releases stopped being
  // signed at bundle format 4 — it drops the signing key the schema 1 shape carried. This
  // assertion was left at 1 through that migration, so the first format 4 release failed its
  // desktop-release preflight even though every field read below is present in both shapes.
  if (lock.schemaVersion !== 2) fail("skill_lock_schema_invalid");
  return {
    releaseId: requiredString(lock.releaseId, "skill_release_id_invalid"),
    releaseSequence: requiredInteger(lock.releaseSequence, "skill_release_sequence_invalid"),
    bundleFormatVersion: requiredInteger(
      lock.bundleFormatVersion,
      "skill_bundle_format_invalid",
    ),
    minimumAppServerVersion: requiredString(
      lock.minimumAppServerVersion,
      "skill_minimum_app_server_invalid",
      VERSION,
    ),
    maximumAppServerVersion: requiredString(
      lock.maximumAppServerVersion,
      "skill_maximum_app_server_invalid",
      VERSION,
    ),
    minimumPrivateProtocolVersion: requiredInteger(
      lock.minimumPrivateProtocolVersion,
      "skill_minimum_protocol_invalid",
    ),
    maximumPrivateProtocolVersion: requiredInteger(
      lock.maximumPrivateProtocolVersion,
      "skill_maximum_protocol_invalid",
    ),
  };
}

function funasrIdentity(lock, releasePlatform) {
  if (lock.schemaVersion !== 3) fail("funasr_lock_schema_invalid");
  requiredString(lock.signingPublicKeyPem, "funasr_signing_public_key_invalid");
  const platforms = platformNames(lock.platforms, "funasr_platforms_invalid");
  const selected = lock.platforms?.[releasePlatform];
  if (!selected) {
    fail(`${releasePlatform === "windows-x64" ? "windows" : "macos"}_release_platform_missing`);
  }
  const platformSourceRevisions = {};
  for (const platform of platforms) {
    const sourceRevision = lock.platforms[platform]?.sourceRevision;
    if (sourceRevision !== undefined) {
      platformSourceRevisions[platform] = requiredString(
        sourceRevision,
        "funasr_source_revision_invalid",
        SHA40,
      );
    }
  }
  return {
    releaseTag: requiredString(selected.releaseTag, "funasr_release_tag_invalid"),
    version: requiredString(selected.version, "funasr_version_invalid", VERSION),
    sourceCommit: requiredString(selected.sourceCommit, "funasr_source_commit_invalid", SHA40),
    signingKeyId: requiredString(lock.signingKeyId, "funasr_signing_key_invalid"),
    platforms,
    platformSourceRevisions,
  };
}

function assertReleasePlatforms(releaseStatus, externalRuntime, funasr) {
  const required = requiredReleasePlatforms(releaseStatus);
  for (const platform of required) {
    if (!externalRuntime.platforms.includes(platform) || !funasr.platforms.includes(platform)) {
      fail(`${platform === "windows-x64" ? "windows" : "macos"}_release_platform_missing`);
    }
  }
  if (required.includes("windows-x64") && !funasr.platformSourceRevisions["windows-x64"]) {
    fail("funasr_source_revision_invalid");
  }
}

function requiredReleasePlatforms(releaseStatus) {
  return releaseStatus === "cross-platform-complete"
    ? ["darwin-arm64", "windows-x64"]
    : ["windows-x64"];
}

// The FunASR model component is an external release artifact, and its identity is no
// longer derivable from the FunASR release.
//
// This used to require provenance's `sourceIdentity` to equal a digest of the FunASR
// lock, because the models were extracted from the FunASR release itself. They no
// longer are: the release ships binaries only, its `models/` directory is absent, and
// `funAsrPayloadMatches` requires the vendored copy to stay empty. Model bytes are
// packaged and published to OSS on their own cadence. So no FunASR lock version can
// reproduce the published component's identity, and no current lock can rebuild the
// models either — the check became unsatisfiable rather than merely failing.
//
// What still has to hold is that the component the release contract points at is the
// one provenance actually attests, which `contentId` states directly.
function assertExternalRuntimeComponentsCurrent({ runtimeLock, provenance, releaseStatus }) {
  for (const platform of requiredReleasePlatforms(releaseStatus)) {
    const active = provenance?.platforms?.[platform];
    const attested = Array.isArray(active?.components)
      ? active.components.find(({ name }) => name === "funasr")
      : undefined;
    const published = Array.isArray(runtimeLock?.platforms?.[platform]?.components)
      ? runtimeLock.platforms[platform].components.find(({ name }) => name === "funasr")
      : undefined;
    if (![1, 2].includes(active?.schemaVersion) || active.platform !== platform
      || !SHA256.test(attested?.contentId ?? "")
      || attested.contentId !== published?.contentId) {
      fail("desktop_runtime_source_stale");
    }
  }
}

function assertCompatible(bundledSource, skills) {
  if (bundledSource.privateSkillBundleFormat !== skills.bundleFormatVersion) {
    fail("runtime_skill_bundle_incompatible");
  }
  if (
    bundledSource.privateProtocolVersion < skills.minimumPrivateProtocolVersion
    || bundledSource.privateProtocolVersion > skills.maximumPrivateProtocolVersion
  ) {
    fail("runtime_skill_protocol_incompatible");
  }
  if (
    bundledSource.catalystPackageVersion !== skills.minimumAppServerVersion
    || bundledSource.catalystPackageVersion !== skills.maximumAppServerVersion
  ) {
    fail("runtime_skill_app_server_incompatible");
  }
}

export function buildReleaseInputs({ root = process.cwd(), tag, releaseStatus }) {
  const packageJson = readJson(root, "apps/desktop/package.json", "desktop_package");
  const identity = validateReleaseIdentity({
    tag,
    version: packageJson.version,
    releaseStatus,
  });
  const bundledSource = bundledSourceIdentity(readJson(
    root,
    "runtime/desktop-bundled-source.lock.json",
    "bundled_source_lock",
  ));
  const desktopRuntimeLock = readJson(
    root,
    "runtime/desktop-runtime.lock.json",
    "desktop_runtime_lock",
  );
  const skills = skillIdentity(readJson(
    root,
    "runtime/skill-release.lock.json",
    "skill_lock",
  ));
  const funasrLock = readJson(
    root,
    "runtime/funasr-release.lock.json",
    "funasr_lock",
  );
  const funasr = funasrIdentity(funasrLock, "windows-x64");
  const desktopRuntimeProvenance = readJson(
    root,
    "runtime/desktop-runtime.provenance.json",
    "desktop_runtime_provenance",
  );
  assertCompatible(bundledSource, skills);
  const externalRuntime = assertDesktopRuntimeLock(desktopRuntimeLock, identity.releaseStatus);
  assertReleasePlatforms(identity.releaseStatus, externalRuntime, funasr);
  assertExternalRuntimeComponentsCurrent({
    runtimeLock: desktopRuntimeLock,
    provenance: desktopRuntimeProvenance,
    releaseStatus: identity.releaseStatus,
  });
  return { schemaVersion: 2, ...identity, bundledSource, skills, funasr, externalRuntime };
}

function assertDesktopRuntimeLock(lock, releaseStatus) {
  const requiredPlatforms = releaseStatus === "cross-platform-complete"
    ? ["darwin-arm64", "windows-x64"]
    : ["windows-x64"];
  try {
    validatePublishedDesktopRuntimeLock(lock, { requiredPlatforms });
    return {
      platforms: Object.keys(lock.platforms).sort(),
      componentSetIds: Object.fromEntries(
        Object.entries(lock.platforms).sort(([left], [right]) => left.localeCompare(right))
          .map(([platform, selected]) => [platform, selected.componentSetId]),
      ),
    };
  } catch {
    fail("desktop_runtime_lock_invalid");
  }
}

export function parseArguments(argv) {
  const options = { root: process.cwd() };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help") return { help: true };
    if (!["--root", "--tag", "--release-status"].includes(argument)) fail("unknown_argument");
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) fail("argument_value_missing");
    index += 1;
    if (argument === "--root") options.root = path.resolve(value);
    if (argument === "--tag") options.tag = value;
    if (argument === "--release-status") options.releaseStatus = value;
  }
  return options;
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortValue(child)]),
  );
}

export function stableJson(value) {
  return `${JSON.stringify(sortValue(value))}\n`;
}

function usage() {
  return [
    "Usage: node scripts/release/verify-desktop-release-inputs.mjs",
    "  --tag desktop-vX.Y.Z",
    "  --release-status windows-complete|cross-platform-complete",
    "  [--root PATH]",
  ].join("\n");
}

function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    process.stdout.write(stableJson(buildReleaseInputs(options)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "release_input_error"}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
