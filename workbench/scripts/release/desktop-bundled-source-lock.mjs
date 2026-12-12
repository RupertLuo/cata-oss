const EXACT_FIELDS = [
  "schemaVersion",
  "repository",
  "sourceCommit",
  "codexRepository",
  "codexRevision",
  "catalystPackageVersion",
  "privateSkillBundleFormat",
  "privateProtocolVersion",
  "protocolSchemaDigest",
];
const COMMIT = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function fail(reason) {
  throw new Error(`desktop bundled source lock is invalid: ${reason}`);
}

export function validateDesktopBundledSourceLock(lock) {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) fail("document");
  const fields = Object.keys(lock);
  if (fields.length !== EXACT_FIELDS.length || fields.some((field) => !EXACT_FIELDS.includes(field))) {
    fail("fields");
  }
  if (lock.schemaVersion !== 1
    || lock.repository !== "RupertLuo/catalyst-codex-private"
    || lock.codexRepository !== "RupertLuo/codex"
    || !COMMIT.test(lock.sourceCommit ?? "")
    || !COMMIT.test(lock.codexRevision ?? "")
    || !SEMVER.test(lock.catalystPackageVersion ?? "")
    || !Number.isSafeInteger(lock.privateSkillBundleFormat)
    || lock.privateSkillBundleFormat <= 0
    || !Number.isSafeInteger(lock.privateProtocolVersion)
    || lock.privateProtocolVersion <= 0
    || !SHA256.test(lock.protocolSchemaDigest ?? "")) {
    fail("identity");
  }
  return structuredClone(lock);
}

export function createDesktopBundledSourceLock({
  sourceCommit,
  codexRevision,
  packageVersion,
  compatibility,
}) {
  return validateDesktopBundledSourceLock({
    schemaVersion: 1,
    repository: "RupertLuo/catalyst-codex-private",
    sourceCommit,
    codexRepository: "RupertLuo/codex",
    codexRevision,
    catalystPackageVersion: packageVersion,
    privateSkillBundleFormat: compatibility?.privateSkillBundleFormat,
    privateProtocolVersion: compatibility?.privateProtocolVersion,
    protocolSchemaDigest: compatibility?.protocolSchemaDigest,
  });
}

export function createProtocolBuildIdentity(lock) {
  const validated = validateDesktopBundledSourceLock(lock);
  return {
    catalystPackageVersion: validated.catalystPackageVersion,
    codexRevision: validated.codexRevision,
    privateProtocolVersion: validated.privateProtocolVersion,
    protocolSchemaDigest: validated.protocolSchemaDigest,
  };
}

export function assertCoreBinaryProtocolIdentity(bytes, lock) {
  const identity = createProtocolBuildIdentity(lock);
  const binary = Buffer.from(bytes);
  if (!binary.includes(Buffer.from(identity.codexRevision))) {
    throw new Error("Core binary does not embed the bundled codex revision.");
  }
  if (!binary.includes(Buffer.from(identity.protocolSchemaDigest))) {
    throw new Error("Core binary does not embed the bundled protocol schema digest.");
  }
}
