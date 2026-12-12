import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { runtimePlatform, validateRuntimeLock } from "../runtime-release-lock.mjs";

const SHA = (value) => createHash("sha256").update(value).digest("hex");

function lockedAsset(id) {
  return {
    url: `https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/${id}`,
    length: 10,
    sha256: "a".repeat(64),
  };
}

function runtimeLockFixture() {
  return {
    schemaVersion: 3,
    signingKeyId: "runtime-key",
    signingPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nkey\n-----END PUBLIC KEY-----\n",
    platforms: {
      "windows-x64": {
        releaseTag: "runtime-v0.1.0-dev.20",
        runtimeVersion: "0.1.0-dev.20",
        catalystPackageVersion: "0.1.0",
        codexRevision: "b".repeat(40),
        privateSkillBundleFormat: 4,
        privateProtocolVersion: 40,
        protocolSchemaDigest: "c".repeat(64),
        sourceCommit: "d".repeat(40),
        archive: lockedAsset(1),
        manifest: lockedAsset(2),
        signature: lockedAsset(3),
      },
    },
  };
}

test("Runtime lock selector requires an exact schema v3 platform identity", () => {
  const lock = runtimeLockFixture();
  assert.equal(validateRuntimeLock(lock), lock);
  assert.equal(runtimePlatform(lock, "windows-x64").privateProtocolVersion, 40);

  assert.throws(() => validateRuntimeLock({ ...lock, schemaVersion: 2 }), /schema/u);
  assert.throws(() => validateRuntimeLock({ ...lock, runtimeVersion: "0.1.0" }), /schema/u);
  const mixed = structuredClone(lock);
  mixed.platforms["windows-x64"].unexpected = true;
  assert.throws(() => validateRuntimeLock(mixed), /platform identity/u);
  const missingAsset = structuredClone(lock);
  delete missingAsset.platforms["windows-x64"].signature;
  assert.throws(() => validateRuntimeLock(missingAsset), /platform identity/u);
  const untrustedAsset = structuredClone(lock);
  untrustedAsset.platforms["windows-x64"].archive.url = "https://example.test/runtime.zip";
  assert.throws(() => validateRuntimeLock(untrustedAsset), /platform identity/u);
});

function signingFixture(keyId) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    keyId,
    privateKey,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

function asset(name, bytes, id) {
  return {
    name,
    url: `https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/${id}`,
    size: bytes.length,
    digest: `sha256:${SHA(bytes)}`,
  };
}

function signedDocument(value, signing) {
  const manifest = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  const signature = Buffer.from(`${JSON.stringify({
    keyId: signing.keyId,
    signature: sign(null, manifest, signing.privateKey).toString("base64url"),
  }, null, 2)}\n`);
  return { manifest, signature };
}

function runtimePlatformFixture(signing, platform, sourceCommit, firstAssetId) {
  const manifestValue = {
    schemaVersion: 1,
    runtimeVersion: "0.1.0-dev.13",
    platform,
    createdAt: "2026-07-15T00:00:00Z",
    sourceCommit,
    codexRevision: "b".repeat(40),
    privateSkillBundleFormat: 4,
    privateProtocolVersion: 39,
    protocolSchemaDigest: "c".repeat(64),
    files: [],
  };
  const { manifest, signature } = signedDocument(manifestValue, signing);
  const archive = Buffer.from("runtime archive");
  const assets = [
    asset(`catalyst-runtime-${platform}-0.1.0-dev.13.zip`, archive, firstAssetId),
    asset(`runtime-manifest-${platform}.json`, manifest, firstAssetId + 1),
    asset(`runtime-manifest-${platform}.sig`, signature, firstAssetId + 2),
  ];
  return { archive, assets, manifest, signature };
}

function runtimeFixture(signing, includeWindows = false) {
  const darwin = runtimePlatformFixture(signing, "darwin-arm64", "a".repeat(40), 1);
  const windows = runtimePlatformFixture(signing, "windows-x64", "e".repeat(40), 7);
  const assets = includeWindows ? [...darwin.assets, ...windows.assets] : darwin.assets;
  return {
    release: {
      tag_name: "runtime-v0.1.0-dev.13",
      draft: false,
      prerelease: true,
      assets,
    },
    contents: new Map([
      [darwin.assets[0].name, darwin.archive],
      [darwin.assets[1].name, darwin.manifest],
      [darwin.assets[2].name, darwin.signature],
      ...(includeWindows ? [
        [windows.assets[0].name, windows.archive],
        [windows.assets[1].name, windows.manifest],
        [windows.assets[2].name, windows.signature],
      ] : []),
    ]),
  };
}

// A Skill Release ships two assets and carries no signature.
function skillFixture() {
  const bundle = Buffer.from("skill bundle");
  const manifestValue = {
    schemaVersion: 2,
    releaseId: "skills-v2026.07.15.1",
    releaseSequence: 8,
    createdAt: "2026-07-15T00:00:00Z",
    bundleFormatVersion: 4,
    bundleLength: bundle.length,
    bundleSha256: SHA(bundle),
    packageCount: 66,
    minimumAppServerVersion: "0.1.0",
    maximumAppServerVersion: "0.1.0",
    minimumPrivateProtocolVersion: 39,
    maximumPrivateProtocolVersion: 40,
  };
  const manifest = Buffer.from(`${JSON.stringify(manifestValue)}
`);
  const assets = [
    asset("private-skills.bundle", bundle, 4),
    asset("private-skills-manifest.json", manifest, 5),
  ];
  return {
    release: {
      tag_name: "skills-v2026.07.15.1",
      draft: false,
      prerelease: true,
      assets,
    },
    contents: new Map([[assets[1].name, manifest]]),
  };
}

async function loadSubject() {
  return import("../update-release-locks.mjs");
}

test("CLI accepts pnpm's forwarded argument separator", () => {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../update-release-locks.mjs",
  );
  const result = spawnSync(process.execPath, [script, "--", "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/u);
});

test("builds signed Runtime and Skill locks from GitHub release metadata", async () => {
  const subject = await loadSubject();
  const runtimeSigning = signingFixture("runtime-release-root-2026-01");
  const runtime = runtimeFixture(runtimeSigning);
  const skill = skillFixture();

  const downloadedRuntimeAssets = [];
  const runtimeLock = await subject.buildRuntimeLock({
    platform: "darwin-arm64",
    release: runtime.release,
    currentLock: {
      ...runtimeLockFixture(),
      signingKeyId: runtimeSigning.keyId,
      signingPublicKeyPem: runtimeSigning.publicKeyPem,
    },
    downloadAsset: async ({ name }) => {
      downloadedRuntimeAssets.push(name);
      return runtime.contents.get(name);
    },
  });
  const skillLock = await subject.buildSkillLock({
    release: skill.release,
    currentLock: { releaseId: "skills-v2026.07.01.1", releaseSequence: 7 },
    downloadAsset: async ({ name }) => skill.contents.get(name),
  });

  subject.assertCompatible(runtimeLock.platforms["darwin-arm64"], skillLock);
  assert.deepEqual(downloadedRuntimeAssets.sort(), runtime.release.assets.map(({ name }) => name).sort());
  assert.equal(runtimeLock.schemaVersion, 3);
  assert.equal(runtimeLock.platforms["darwin-arm64"].releaseTag, "runtime-v0.1.0-dev.13");
  assert.equal(runtimeLock.platforms["darwin-arm64"].sourceCommit, "a".repeat(40));
  assert.equal(runtimeLock.platforms["darwin-arm64"].archive.sha256, SHA(Buffer.from("runtime archive")));
  assert.equal(skillLock.releaseSequence, 8);
  assert.equal(skillLock.bundle.sha256, SHA(Buffer.from("skill bundle")));
});

test("adds Windows Runtime without changing the macOS platform identity", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-01");
  const runtime = runtimeFixture(signing, true);
  const darwinBefore = {
    releaseTag: "runtime-v0.1.0-dev.12",
    runtimeVersion: "0.1.0-dev.12",
    catalystPackageVersion: "0.1.0",
    codexRevision: "d".repeat(40),
    privateSkillBundleFormat: 4,
    privateProtocolVersion: 39,
    protocolSchemaDigest: "f".repeat(64),
    sourceCommit: "a".repeat(40),
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/90", length: 1, sha256: "1".repeat(64) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/91", length: 1, sha256: "2".repeat(64) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/92", length: 1, sha256: "3".repeat(64) },
  };
  const runtimeLock = await subject.buildRuntimeLock({
    platform: "windows-x64",
    release: runtime.release,
    currentLock: {
      schemaVersion: 3,
      signingKeyId: signing.keyId,
      signingPublicKeyPem: signing.publicKeyPem,
      platforms: { "darwin-arm64": darwinBefore },
    },
    downloadAsset: async ({ name }) => runtime.contents.get(name),
  });

  assert.deepEqual(runtimeLock.platforms["darwin-arm64"], darwinBefore);
  assert.equal(runtimeLock.platforms["windows-x64"].sourceCommit, "e".repeat(40));
  assert.deepEqual(
    Object.keys(runtimeLock.platforms).sort(),
    ["darwin-arm64", "windows-x64"],
  );
});

test("CLI repeats --platform for a Runtime and refuses it for FunASR", () => {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../update-release-locks.mjs",
  );
  const run = (...argv) => spawnSync(process.execPath, [script, ...argv], { encoding: "utf8" });

  // A bundle-format migration has no legal single-platform intermediate state, so every platform
  // and the Skill tag must land in one write. Reaching the network here means parsing accepted it.
  const both = run(
    "--runtime-tag", "runtime-v0", "--platform", "windows-x64",
    "--platform", "darwin-arm64", "--skill-tag", "skills-v0",
  );
  assert.doesNotMatch(both.stderr, /require --platform|repeated|one platform at a time/u);

  assert.match(run("--runtime-tag", "runtime-v0").stderr, /require --platform/u);
  assert.match(
    run("--funasr-tag", "v0", "--platform", "windows-x64", "--platform", "darwin-arm64").stderr,
    /one platform at a time/u,
  );
  assert.match(
    run("--runtime-tag", "runtime-v0", "--platform", "windows-x64", "--platform", "windows-x64")
      .stderr,
    /repeated with the same value/u,
  );
});

test("folds several platforms into one lock, each carrying the others through", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-01");
  const stale = {
    releaseTag: "runtime-v0.1.0-dev.12",
    runtimeVersion: "0.1.0-dev.12",
    catalystPackageVersion: "0.1.0",
    codexRevision: "d".repeat(40),
    privateSkillBundleFormat: 3,
    privateProtocolVersion: 39,
    protocolSchemaDigest: "f".repeat(64),
    sourceCommit: "a".repeat(40),
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/90", length: 1, sha256: "1".repeat(64) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/91", length: 1, sha256: "2".repeat(64) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/92", length: 1, sha256: "3".repeat(64) },
  };
  let lock = {
    schemaVersion: 3,
    signingKeyId: signing.keyId,
    signingPublicKeyPem: signing.publicKeyPem,
    platforms: { "darwin-arm64": stale, "windows-x64": { ...stale, sourceCommit: "b".repeat(40) } },
  };

  // The CLI folds platform by platform against the accumulating lock; replacing both must leave
  // neither on the old bundle format, which is what makes the 3 -> 4 migration expressible.
  for (const platform of ["windows-x64", "darwin-arm64"]) {
    const runtime = runtimeFixture(signing, platform === "windows-x64");
    lock = await subject.buildRuntimeLock({
      platform,
      release: runtime.release,
      currentLock: lock,
      downloadAsset: async ({ name }) => runtime.contents.get(name),
    });
  }

  assert.deepEqual(Object.keys(lock.platforms).sort(), ["darwin-arm64", "windows-x64"]);
  for (const identity of Object.values(lock.platforms)) {
    assert.notEqual(identity.releaseTag, stale.releaseTag);
  }
});

test("rejects drafts and invalid manifest signatures", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-01");
  const fixture = runtimeFixture(signing);
  fixture.release.draft = true;

  await assert.rejects(
    subject.buildRuntimeLock({
      platform: "darwin-arm64",
      release: fixture.release,
      currentLock: {
        ...runtimeLockFixture(),
        signingKeyId: signing.keyId,
        signingPublicKeyPem: signing.publicKeyPem,
      },
      downloadAsset: async ({ name }) => fixture.contents.get(name),
    }),
    /draft/i,
  );

  fixture.release.draft = false;
  const signature = fixture.contents.get("runtime-manifest-darwin-arm64.sig").toString();
  // Flip the first base64 character to one it is not. Overwriting it with a fixed "A" left the
  // signature untouched on the roughly one run in sixty-four where it already began with "A" —
  // signingFixture mints a fresh key every run — and the test then failed for having nothing to
  // reject, which reads exactly like the verification having broken.
  const tampered = signature.replace(
    /("signature": ")(.)/u,
    (_match, prefix, first) => `${prefix}${first === "A" ? "B" : "A"}`,
  );
  assert.notEqual(tampered, signature, "the signature must actually be tampered with");
  fixture.contents.set("runtime-manifest-darwin-arm64.sig", Buffer.from(tampered));
  await assert.rejects(
    subject.buildRuntimeLock({
      platform: "darwin-arm64",
      release: fixture.release,
      currentLock: {
        ...runtimeLockFixture(),
        signingKeyId: signing.keyId,
        signingPublicKeyPem: signing.publicKeyPem,
      },
      downloadAsset: async ({ name }) => fixture.contents.get(name),
    }),
    /signature|digest/i,
  );
});

test("refuses to update a schema v2 Runtime lock", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-01");
  const fixture = runtimeFixture(signing);
  await assert.rejects(subject.buildRuntimeLock({
    platform: "darwin-arm64",
    release: fixture.release,
    currentLock: {
      ...runtimeLockFixture(),
      schemaVersion: 2,
      signingKeyId: signing.keyId,
      signingPublicKeyPem: signing.publicKeyPem,
    },
    downloadAsset: async ({ name }) => fixture.contents.get(name),
  }), /schema/u);
});

test("refuses to overwrite different assets under an existing platform tag", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-01");
  const fixture = runtimeFixture(signing);
  const currentLock = await subject.buildRuntimeLock({
    platform: "darwin-arm64",
    release: fixture.release,
    currentLock: {
      ...runtimeLockFixture(),
      signingKeyId: signing.keyId,
      signingPublicKeyPem: signing.publicKeyPem,
    },
    downloadAsset: async ({ name }) => fixture.contents.get(name),
  });
  currentLock.platforms["darwin-arm64"].archive.sha256 = "f".repeat(64);

  await assert.rejects(subject.buildRuntimeLock({
    platform: "darwin-arm64",
    release: fixture.release,
    currentLock,
    downloadAsset: async ({ name }) => fixture.contents.get(name),
  }), /existing Runtime tag has different assets/u);
});

test("rejects incompatible Runtime and Skill identities", async () => {
  const { assertCompatible } = await loadSubject();
  assert.throws(
    () => assertCompatible(
      { privateSkillBundleFormat: 4, privateProtocolVersion: 39, runtimeVersion: "0.1.0" },
      {
        bundleFormatVersion: 3,
        minimumPrivateProtocolVersion: 38,
        maximumPrivateProtocolVersion: 38,
        minimumAppServerVersion: "0.1.0",
        maximumAppServerVersion: "0.1.0",
      },
    ),
    /incompatible/i,
  );
});

const FUNASR_ASSETS = "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets";

function funasrAsset(name, bytes, id) {
  return { name, url: `${FUNASR_ASSETS}/${id}`, size: bytes.length, digest: `sha256:${SHA(bytes)}` };
}

/// The archive is never downloaded, so the fixture only has to look like one on GitHub: a large
/// declared size with bytes nobody reads.
function funasrFixture(signing, platform, { signed = true, id = 100 } = {}) {
  const archiveName = `funasr-runtime-${platform}-0.1.0-rc.9${platform === "windows-x64" ? ".zip" : ".tar.gz"}`;
  const archiveBytes = Buffer.from("funasr archive");
  const manifestValue = {
    schema_version: 1,
    version: "0.1.0-rc.9",
    platform,
    source_commit: "b".repeat(40),
    source_revision: "b".repeat(40),
    package_root: "catalyst-funasr",
    archive: { name: archiveName, bytes: archiveBytes.length, sha256: SHA(archiveBytes) },
    files: [],
  };
  const { manifest, signature } = signedDocument(manifestValue, signing);
  const assets = [
    funasrAsset(archiveName, archiveBytes, id),
    funasrAsset(`funasr-release-manifest-${platform}.json`, manifest, id + 1),
  ];
  const contents = new Map([[archiveName, archiveBytes], [`funasr-release-manifest-${platform}.json`, manifest]]);
  if (signed) {
    assets.push(funasrAsset(`funasr-release-manifest-${platform}.sig.json`, signature, id + 2));
    contents.set(`funasr-release-manifest-${platform}.sig.json`, signature);
  }
  return { release: { tag_name: "v0.1.0-rc.9", draft: false, assets }, contents };
}

function funasrLockFixture(signing, platform, { signed = true } = {}) {
  return {
    schemaVersion: 3,
    signingKeyId: signing.keyId,
    signingPublicKeyPem: signing.publicKeyPem,
    platforms: {
      [platform]: {
        releaseTag: "v0.1.0-rc.8",
        version: "0.1.0-rc.8",
        sourceCommit: "a".repeat(40),
        sourceRevision: "a".repeat(40),
        packageRoot: "catalyst-funasr",
        archive: { url: `${FUNASR_ASSETS}/1`, name: "old.zip", length: 5, sha256: "1".repeat(64) },
        manifest: { url: `${FUNASR_ASSETS}/2`, name: "old.json", length: 5, sha256: "2".repeat(64) },
        ...(signed
          ? { signature: { url: `${FUNASR_ASSETS}/3`, name: "old.sig.json", length: 5, sha256: "3".repeat(64) } }
          : {}),
      },
    },
  };
}

test("builds a FunASR lock from the signed manifest without reading the archive", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-02");
  const fixture = funasrFixture(signing, "windows-x64");
  const requested = [];

  const lock = await subject.buildFunAsrLock({
    platform: "windows-x64",
    release: fixture.release,
    currentLock: funasrLockFixture(signing, "windows-x64"),
    downloadAsset: async (asset) => {
      requested.push(asset.name);
      return fixture.contents.get(asset.name);
    },
  });

  const identity = lock.platforms["windows-x64"];
  assert.equal(identity.releaseTag, "v0.1.0-rc.9");
  assert.equal(identity.version, "0.1.0-rc.9");
  assert.equal(identity.archive.name, "funasr-runtime-windows-x64-0.1.0-rc.9.zip");
  assert.equal(identity.archive.sha256, SHA(Buffer.from("funasr archive")));
  assert.ok(identity.signature, "a signed platform keeps its signature");
  // The archive is hundreds of megabytes in production; downloading it to hash it would make the
  // updater unusable, so its identity comes from GitHub's digest and the manifest that names it.
  assert.ok(
    !requested.includes("funasr-runtime-windows-x64-0.1.0-rc.9.zip"),
    `archive must not be downloaded, got ${requested.join(", ")}`,
  );
});

test("keeps a FunASR platform that publishes no signature signature-free", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-02");
  const fixture = funasrFixture(signing, "darwin-arm64", { signed: false });

  const lock = await subject.buildFunAsrLock({
    platform: "darwin-arm64",
    release: fixture.release,
    currentLock: funasrLockFixture(signing, "darwin-arm64", { signed: false }),
    downloadAsset: async (asset) => fixture.contents.get(asset.name),
  });

  assert.ok(
    !("signature" in lock.platforms["darwin-arm64"]),
    "darwin publishes no signature, so the lock must not invent one",
  );
});

test("refuses a FunASR release that drops a signature the lock requires", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-02");
  const fixture = funasrFixture(signing, "windows-x64", { signed: false });

  await assert.rejects(
    subject.buildFunAsrLock({
      platform: "windows-x64",
      release: fixture.release,
      currentLock: funasrLockFixture(signing, "windows-x64"),
      downloadAsset: async (asset) => fixture.contents.get(asset.name),
    }),
    /missing the windows-x64 FunASR manifest signature/i,
  );
});

test("updating one FunASR platform leaves the other untouched", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-02");
  const fixture = funasrFixture(signing, "windows-x64");
  const current = funasrLockFixture(signing, "windows-x64");
  current.platforms["darwin-arm64"] = funasrLockFixture(signing, "darwin-arm64", { signed: false })
    .platforms["darwin-arm64"];
  const darwinBefore = structuredClone(current.platforms["darwin-arm64"]);

  const lock = await subject.buildFunAsrLock({
    platform: "windows-x64",
    release: fixture.release,
    currentLock: current,
    downloadAsset: async (asset) => fixture.contents.get(asset.name),
  });

  assert.deepEqual(lock.platforms["darwin-arm64"], darwinBefore);
});

test("rejects a FunASR manifest whose archive disagrees with the release asset", async () => {
  const subject = await loadSubject();
  const signing = signingFixture("runtime-release-root-2026-02");
  const fixture = funasrFixture(signing, "windows-x64");
  // Same signature, different archive bytes: the digest recorded in the lock is only trustworthy
  // because the signed manifest vouches for it, so disagreement has to be fatal.
  const archiveName = "funasr-runtime-windows-x64-0.1.0-rc.9.zip";
  const tampered = Buffer.from("different archive");
  fixture.release.assets = fixture.release.assets.map((asset) => (
    asset.name === archiveName ? funasrAsset(archiveName, tampered, 100) : asset
  ));

  await assert.rejects(
    subject.buildFunAsrLock({
      platform: "windows-x64",
      release: fixture.release,
      currentLock: funasrLockFixture(signing, "windows-x64"),
      downloadAsset: async (asset) => fixture.contents.get(asset.name),
    }),
    /does not match the signed manifest/i,
  );
});
