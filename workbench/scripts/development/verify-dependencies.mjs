import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertRuntimeSkillCompatible,
  runtimePlatform,
  targetRuntimePlatform,
  validateRuntimeLock,
} from '../runtime-release-lock.mjs';

const SHA256 = /^[0-9a-f]{64}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const REQUIRED_ACCOUNT_METHODS = [
  'catalyst/account/loginV2',
  'catalyst/account/registerStart',
  'catalyst/account/registerVerify',
  'catalyst/account/passwordResetStart',
  'catalyst/account/passwordResetComplete',
];
const SKILL_LOCK_FIELDS = [
  'schemaVersion',
  'releaseId',
  'releaseSequence',
  'bundleFormatVersion',
  'minimumAppServerVersion',
  'maximumAppServerVersion',
  'minimumPrivateProtocolVersion',
  'maximumPrivateProtocolVersion',
  'bundle',
  'manifest',
];

function hasExactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');
}

async function readJson(root, relativePath) {
  try {
    return JSON.parse(await readFile(resolve(root, relativePath), 'utf8'));
  } catch {
    // error-policy: expected-failure an unreadable dependency manifest is reported by the caller's validation status
    return null;
  }
}

function validAsset(asset) {
  return asset
    && typeof asset.url === 'string'
    && asset.url.startsWith('https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/')
    && Number.isSafeInteger(asset.length)
    && asset.length > 0
    && SHA256.test(asset.sha256);
}

function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(value ?? '');
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? null]
    : null;
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === null) return 1;
  if (b[3] === null) return -1;
  return a[3].localeCompare(b[3], 'en', { numeric: true });
}

function validSkillLock(lock) {
  const appRange = compareVersions(
    lock?.minimumAppServerVersion,
    lock?.maximumAppServerVersion,
  );
  return hasExactFields(lock, SKILL_LOCK_FIELDS)
    && lock.schemaVersion === 2
    && typeof lock.releaseId === 'string'
    && lock.releaseId.length > 0
    && Number.isSafeInteger(lock.releaseSequence)
    && lock.releaseSequence > 0
    && Number.isSafeInteger(lock.bundleFormatVersion)
    && lock.bundleFormatVersion > 0
    && VERSION.test(lock.minimumAppServerVersion ?? '')
    && VERSION.test(lock.maximumAppServerVersion ?? '')
    && appRange !== null
    && appRange <= 0
    && Number.isSafeInteger(lock.minimumPrivateProtocolVersion)
    && lock.minimumPrivateProtocolVersion > 0
    && Number.isSafeInteger(lock.maximumPrivateProtocolVersion)
    && lock.maximumPrivateProtocolVersion >= lock.minimumPrivateProtocolVersion
    && validAsset(lock.bundle)
    && validAsset(lock.manifest);
}

export async function verifyDependencies(
  root = process.cwd(),
  host = { platform: process.platform, arch: process.arch },
  { sourceRuntime = false } = {},
) {
  const runtime = await readJson(root, 'runtime/runtime-release.lock.json');
  const skills = await readJson(root, 'runtime/skill-release.lock.json');
  if (!runtime || !skills) return { ok: false, code: 'release_lock_missing' };

  if (!validSkillLock(skills)) {
    return { ok: false, code: 'release_lock_invalid' };
  }

  let runtimeCandidates;
  try {
    validateRuntimeLock(runtime);
    try {
      runtimeCandidates = [runtimePlatform(
        runtime,
        targetRuntimePlatform(host.platform, host.arch),
      )];
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('unsupported Runtime target:')) {
        throw error;
      }
      runtimeCandidates = Object.values(runtime.platforms);
    }
  } catch {
    return { ok: false, code: 'release_lock_invalid' };
  }

  try {
    for (const identity of Object.values(runtime.platforms)) {
      assertRuntimeSkillCompatible(identity, skills);
    }
  } catch {
    return { ok: false, code: 'release_lock_incompatible' };
  }

  const manifests = [];
  for (const relativePath of [
    'runtime/protocol-lock.json',
    'runtime/protocol/json/manifest.json',
    'runtime/protocol/typescript/manifest.json',
  ]) {
    const manifest = await readJson(root, relativePath);
    if (!manifest) return { ok: false, code: 'protocol_identity_mismatch' };
    manifests.push(manifest);
  }
  const matchesRuntime = (identity) => {
    const expected = {
      catalystPackageVersion: identity.catalystPackageVersion,
      codexRevision: identity.codexRevision,
      privateProtocolVersion: identity.privateProtocolVersion,
      schemaDigest: identity.protocolSchemaDigest,
    };
    return manifests.every((manifest) => (
      Object.entries(expected).every(([key, value]) => manifest[key] === value)
    ));
  };
  if (!runtimeCandidates.some(matchesRuntime)) {
    return { ok: false, code: 'protocol_identity_mismatch' };
  }
  if (!sourceRuntime && !manifests.slice(1).every((manifest) => (
    Array.isArray(manifest.catalystMethods)
      && REQUIRED_ACCOUNT_METHODS.every((method) => manifest.catalystMethods.includes(method))
  ))) {
    return { ok: false, code: 'account_runtime_upgrade_required' };
  }
  return { ok: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await verifyDependencies(process.cwd(), undefined, {
    sourceRuntime: process.argv.includes('--source-runtime'),
  });
  if (!result.ok) {
    console.error(JSON.stringify(result));
    if (result.code === 'account_runtime_upgrade_required') {
      console.error('The locked Runtime does not support email account recovery. Publish and sync a compatible Runtime Release, or use the documented source Runtime development mode.');
    }
    process.exitCode = 1;
  }
}
