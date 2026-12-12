import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { verifyDependencies } from './verify-dependencies.mjs';

const hash = 'a'.repeat(64);
const accountMethods = [
  'catalyst/account/loginV2',
  'catalyst/account/registerStart',
  'catalyst/account/registerVerify',
  'catalyst/account/passwordResetStart',
  'catalyst/account/passwordResetComplete',
];
const fixtureHost = { platform: 'win32', arch: 'x64' };
const asset = (name) => ({
  url: `https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/${name}`,
  length: 10,
  sha256: hash,
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'catalyst-release-locks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (relative, value) => {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(value, null, 2)}\n`);
  };
  const read = async (relative) => JSON.parse(await readFile(join(root, relative), 'utf8'));
  const identity = {
    catalystPackageVersion: '0.1.0',
    codexRevision: 'b'.repeat(40),
    privateProtocolVersion: 37,
    schemaDigest: hash,
  };
  await write('runtime/runtime-release.lock.json', {
    schemaVersion: 3,
    signingKeyId: 'runtime-key',
    signingPublicKeyPem: '-----BEGIN PUBLIC KEY-----',
    platforms: {
      'windows-x64': {
        releaseTag: 'runtime-v0.1.0-dev.20',
        runtimeVersion: '0.1.0-dev.20',
        catalystPackageVersion: identity.catalystPackageVersion,
        codexRevision: identity.codexRevision,
        privateSkillBundleFormat: 2,
        privateProtocolVersion: identity.privateProtocolVersion,
        protocolSchemaDigest: identity.schemaDigest,
        sourceCommit: 'b'.repeat(40),
        archive: asset(1),
        manifest: asset(2),
        signature: asset(3),
      },
    },
  });
  await write('runtime/skill-release.lock.json', {
    schemaVersion: 2,
    releaseId: 'skills-v2026.08.05.1',
    releaseSequence: 27,
    bundleFormatVersion: 2,
    minimumAppServerVersion: '0.1.0',
    maximumAppServerVersion: '0.1.0',
    minimumPrivateProtocolVersion: 37,
    maximumPrivateProtocolVersion: 37,
    bundle: asset(4),
    manifest: asset(5),
  });
  for (const relative of ['runtime/protocol-lock.json', 'runtime/protocol/json/manifest.json', 'runtime/protocol/typescript/manifest.json']) {
    await write(relative, { ...identity, catalystMethods: accountMethods });
  }
  return { root, read, write };
}

test('accepts a checkout with current Release locks and no source submodules', async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: true });
});

test('rejects a locked Runtime missing any required account method before launch', async (t) => {
  for (const method of accountMethods) {
    const { root, read, write } = await fixture(t);
    const manifest = await read('runtime/protocol/json/manifest.json');
    manifest.catalystMethods = accountMethods.filter((candidate) => candidate !== method);
    await write('runtime/protocol/json/manifest.json', manifest);
    assert.deepEqual(await verifyDependencies(root, fixtureHost), {
      ok: false,
      code: 'account_runtime_upgrade_required',
    });
    // Source mode builds and verifies its own protocol, rather than using the release snapshots.
    assert.deepEqual(await verifyDependencies(root, fixtureHost, { sourceRuntime: true }), { ok: true });
  }
});

test('rejects missing and malformed Release locks', async (t) => {
  const { root } = await fixture(t);
  await rm(join(root, 'runtime/skill-release.lock.json'));
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: false, code: 'release_lock_missing' });
});

test('rejects a malformed schema 2 Skill lock', async (t) => {
  const { root, read, write } = await fixture(t);
  const lock = await read('runtime/skill-release.lock.json');
  lock.releaseSequence = 0;
  await write('runtime/skill-release.lock.json', lock);
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: false, code: 'release_lock_invalid' });
});

test('rejects malformed Skill v2 release identity fields', async (t) => {
  const cases = [
    ['releaseId', ''],
    ['releaseSequence', 0],
    ['bundleFormatVersion', 0],
    ['minimumAppServerVersion', 'not-a-version'],
    ['maximumPrivateProtocolVersion', 0],
  ];

  for (const [field, value] of cases) {
    await t.test(field, async (subtest) => {
      const { root, read, write } = await fixture(subtest);
      const lock = await read('runtime/skill-release.lock.json');
      lock[field] = value;
      await write('runtime/skill-release.lock.json', lock);
      assert.deepEqual(await verifyDependencies(root, fixtureHost), {
        ok: false,
        code: 'release_lock_invalid',
      });
    });
  }
});

test('rejects malformed Skill v2 compatibility ranges and assets', async (t) => {
  const cases = [
    ['unexpected field', (lock) => {
      lock.unexpected = true;
    }],
    ['reversed app range', (lock) => {
      lock.minimumAppServerVersion = '0.2.0';
      lock.maximumAppServerVersion = '0.1.0';
    }],
    ['reversed protocol range', (lock) => {
      lock.minimumPrivateProtocolVersion = 38;
      lock.maximumPrivateProtocolVersion = 37;
    }],
    ['invalid bundle digest', (lock) => {
      lock.bundle.sha256 = 'not-a-digest';
    }],
  ];

  for (const [name, mutate] of cases) {
    await t.test(name, async (subtest) => {
      const { root, read, write } = await fixture(subtest);
      const lock = await read('runtime/skill-release.lock.json');
      mutate(lock);
      await write('runtime/skill-release.lock.json', lock);
      assert.deepEqual(await verifyDependencies(root, fixtureHost), {
        ok: false,
        code: 'release_lock_invalid',
      });
    });
  }
});

test('rejects protocol snapshots that drift from the Runtime lock', async (t) => {
  const { root, write } = await fixture(t);
  await write('runtime/protocol/json/manifest.json', {});
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: false, code: 'protocol_identity_mismatch' });
});

test('an unsupported CI host accepts snapshots matching one locked Runtime platform', async (t) => {
  const { root, read, write } = await fixture(t);
  const lock = await read('runtime/runtime-release.lock.json');
  const darwin = {
    ...structuredClone(lock.platforms['windows-x64']),
    codexRevision: 'c'.repeat(40),
    protocolSchemaDigest: 'd'.repeat(64),
  };
  lock.platforms['darwin-arm64'] = darwin;
  await write('runtime/runtime-release.lock.json', lock);
  const identity = {
    catalystPackageVersion: darwin.catalystPackageVersion,
    codexRevision: darwin.codexRevision,
    privateProtocolVersion: darwin.privateProtocolVersion,
    schemaDigest: darwin.protocolSchemaDigest,
  };
  for (const relative of ['runtime/protocol-lock.json', 'runtime/protocol/json/manifest.json', 'runtime/protocol/typescript/manifest.json']) {
    await write(relative, { ...identity, catalystMethods: accountMethods });
  }
  assert.deepEqual(
    await verifyDependencies(root, { platform: 'linux', arch: 'x64' }),
    { ok: true },
  );
});

test('an unsupported CI host rejects snapshots mixed across Runtime platforms', async (t) => {
  const { root, read, write } = await fixture(t);
  const lock = await read('runtime/runtime-release.lock.json');
  lock.platforms['darwin-arm64'] = {
    ...structuredClone(lock.platforms['windows-x64']),
    codexRevision: 'c'.repeat(40),
    protocolSchemaDigest: 'd'.repeat(64),
  };
  await write('runtime/runtime-release.lock.json', lock);
  await write('runtime/protocol/json/manifest.json', {
    catalystPackageVersion: '0.1.0',
    codexRevision: 'c'.repeat(40),
    privateProtocolVersion: 37,
    schemaDigest: 'd'.repeat(64),
  });
  assert.deepEqual(
    await verifyDependencies(root, { platform: 'linux', arch: 'x64' }),
    { ok: false, code: 'protocol_identity_mismatch' },
  );
});

test('rejects a Runtime platform without source provenance', async (t) => {
  const { root, read, write } = await fixture(t);
  const lock = await read('runtime/runtime-release.lock.json');
  delete lock.platforms['windows-x64'].sourceCommit;
  await write('runtime/runtime-release.lock.json', lock);
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: false, code: 'release_lock_invalid' });
});

test('rejects any platform identity outside the Skill compatibility range', async (t) => {
  const { root, read, write } = await fixture(t);
  const lock = await read('runtime/runtime-release.lock.json');
  lock.platforms['darwin-arm64'] = {
    ...structuredClone(lock.platforms['windows-x64']),
    releaseTag: 'runtime-v0.1.0-dev.19',
    runtimeVersion: '0.1.0-dev.19',
    privateProtocolVersion: 36,
  };
  await write('runtime/runtime-release.lock.json', lock);
  assert.deepEqual(await verifyDependencies(root, fixtureHost), { ok: false, code: 'release_lock_incompatible' });
});
