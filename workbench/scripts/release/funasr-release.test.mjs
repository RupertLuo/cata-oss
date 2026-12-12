import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as tar from "tar";

import {
  funAsrContentId,
  materializeFunAsrRelease,
  validateArchiveEntry,
  validateFunAsrLock,
} from "../funasr-release.mjs";

const HASH = "a".repeat(64);
const SIGNING = generateKeyPairSync("ed25519");
const SIGNING_KEY_ID = "runtime-release-root-2026-01";

function lock(overrides = {}) {
  return {
    schemaVersion: 3,
    signingKeyId: SIGNING_KEY_ID,
    signingPublicKeyPem: SIGNING.publicKey.export({ type: "spki", format: "pem" }),
    platforms: {
      "darwin-arm64": {
        releaseTag: "v0.1.0-rc.2",
        version: "0.1.0-rc.2",
        sourceCommit: "b".repeat(40),
        packageRoot: "funasr-portable-mac-arm64",
        archive: {
          url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/1",
          name: "funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz",
          length: 1,
          sha256: HASH,
        },
        manifest: {
          url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/2",
          name: "funasr-release-manifest-darwin-arm64.json",
          length: 1,
          sha256: HASH,
        },
        ...overrides,
      },
    },
  };
}

function windowsIdentity(overrides = {}) {
  return {
    releaseTag: "v0.1.0-rc.2",
    version: "0.1.0-rc.2",
    sourceCommit: "b".repeat(40),
    packageRoot: "catalyst-funasr",
    sourceRevision: "e".repeat(40),
    ...overrides,
  };
}

test("validates the exact macOS arm64 release identity", () => {
  assert.equal(validateFunAsrLock(lock(), "darwin-arm64").packageRoot, "funasr-portable-mac-arm64");
  assert.equal(funAsrContentId(lock(), "darwin-arm64"), HASH);
  assert.throws(() => validateFunAsrLock(lock(), "windows-x64"), /does not support windows-x64/);
  assert.throws(() => validateFunAsrLock(lock({ archive: { sha256: "bad" } }), "darwin-arm64"), /archive/);
});

test("selects independent Windows and macOS release identities and rejects schema two", () => {
  const mixed = lock();
  mixed.platforms["windows-x64"] = windowsIdentity({
    releaseTag: "v0.1.0-rc.4",
    version: "0.1.0-rc.4",
    sourceCommit: "f".repeat(40),
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/3", name: "funasr-runtime-windows-x64-0.1.0-rc.4.zip", length: 2, sha256: "c".repeat(64) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/4", name: "funasr-release-manifest-windows-x64.json", length: 3, sha256: "d".repeat(64) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/5", name: "funasr-release-manifest-windows-x64.sig.json", length: 4, sha256: "e".repeat(64) },
  });
  assert.equal(validateFunAsrLock(mixed, "windows-x64").version, "0.1.0-rc.4");
  assert.equal(validateFunAsrLock(mixed, "darwin-arm64").version, "0.1.0-rc.2");
  assert.throws(() => validateFunAsrLock({ ...mixed, schemaVersion: 2 }, "windows-x64"), /schema/i);
});

test("requires the signed Windows ZIP and exact source revision", () => {
  const windows = lock();
  windows.platforms["windows-x64"] = windowsIdentity({
    archive: {
      url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/3",
      name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip",
      length: 2,
      sha256: "c".repeat(64),
    },
    manifest: {
      url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/4",
      name: "funasr-release-manifest-windows-x64.json",
      length: 3,
      sha256: "d".repeat(64),
    },
    signature: {
      url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/5",
      name: "funasr-release-manifest-windows-x64.sig.json",
      length: 4,
      sha256: "f".repeat(64),
    },
  });

  assert.equal(validateFunAsrLock(windows, "windows-x64").sourceRevision, "e".repeat(40));
  const missingSignature = structuredClone(windows);
  delete missingSignature.platforms["windows-x64"].signature;
  assert.throws(() => validateFunAsrLock(missingSignature, "windows-x64"), /signature/i);
  const badRevision = structuredClone(windows);
  badRevision.platforms["windows-x64"].sourceRevision = "old";
  assert.throws(() => validateFunAsrLock(badRevision, "windows-x64"), /revision/i);
});

test("verifies Windows canonical manifest signatures over exact bytes", async () => {
  const releaseLock = lock();
  const manifest = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    version: "0.1.0-rc.2",
    platform: "windows-x64",
    source_commit: "b".repeat(40),
    source_revision: "e".repeat(40),
    package_root: "catalyst-funasr",
    archive: { name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip", bytes: 7, sha256: "c".repeat(64) },
    files: [],
  }, null, 2)}\n`);
  const signature = Buffer.from(`${JSON.stringify({
    keyId: SIGNING_KEY_ID,
    signature: sign(null, manifest, SIGNING.privateKey).toString("base64url"),
  }, null, 2)}\n`);
  releaseLock.platforms["windows-x64"] = windowsIdentity({
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/3", name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip", length: 7, sha256: "c".repeat(64) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/4", name: "funasr-release-manifest-windows-x64.json", length: manifest.length, sha256: sha256(manifest) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/5", name: "funasr-release-manifest-windows-x64.sig.json", length: signature.length, sha256: sha256(signature) },
  });

  const { validateFunAsrManifest } = await import("../funasr-release.mjs");
  assert.doesNotThrow(() => validateFunAsrManifest({
    manifestBytes: manifest,
    signatureBytes: signature,
    lock: releaseLock,
    platform: "windows-x64",
  }));
  const tampered = Buffer.from(manifest);
  tampered[tampered.length - 2] ^= 1;
  assert.throws(() => validateFunAsrManifest({ manifestBytes: tampered, signatureBytes: signature, lock: releaseLock, platform: "windows-x64" }), /signature/i);
});

test("rejects a signed Runtime manifest that bundles models", async () => {
  const payload = Buffer.from("model");
  const manifest = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    version: "0.1.0-rc.2",
    platform: "windows-x64",
    source_commit: "b".repeat(40),
    source_revision: "e".repeat(40),
    package_root: "catalyst-funasr",
    archive: { name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip", bytes: 7, sha256: "c".repeat(64) },
    files: [{ path: "models/model.onnx", bytes: payload.length, sha256: sha256(payload) }],
  }, null, 2)}\n`);
  const signature = Buffer.from(`${JSON.stringify({
    keyId: SIGNING_KEY_ID,
    signature: sign(null, manifest, SIGNING.privateKey).toString("base64url"),
  }, null, 2)}\n`);
  const releaseLock = lock();
  releaseLock.platforms["windows-x64"] = windowsIdentity({
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/3", name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip", length: 7, sha256: "c".repeat(64) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/4", name: "funasr-release-manifest-windows-x64.json", length: manifest.length, sha256: sha256(manifest) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/5", name: "funasr-release-manifest-windows-x64.sig.json", length: signature.length, sha256: sha256(signature) },
  });
  const { validateFunAsrManifest } = await import("../funasr-release.mjs");
  assert.throws(
    () => validateFunAsrManifest({ manifestBytes: manifest, signatureBytes: signature, lock: releaseLock, platform: "windows-x64" }),
    /must not bundle models/i,
  );
});

test("rejects unsafe archive paths and links before extraction", () => {
  for (const entry of [
    { path: "/absolute/file", type: "File" },
    { path: "../escape", type: "File" },
    { path: "root/../../escape", type: "File" },
    { path: "root/link", type: "SymbolicLink", linkpath: "../../escape" },
    { path: "root/device", type: "CharacterDevice" },
  ]) {
    assert.throws(() => validateArchiveEntry(entry, "root"), /archive|link|entry/i);
  }
  assert.doesNotThrow(() => validateArchiveEntry({ path: "root/lib/value.dylib", type: "File" }, "root"));
});

test("materialization rejects byte, digest, and package-root mismatches", async (t) => {
  const fixture = await createReleaseFixture(t);
  await assert.rejects(
    materializeFunAsrRelease({ ...fixture.options, lock: lock({ ...fixture.platform, archive: { ...fixture.platform.archive, length: fixture.archive.length + 1 } }) }),
    /length/,
  );
  await assert.rejects(
    materializeFunAsrRelease({ ...fixture.options, lock: lock({ ...fixture.platform, archive: { ...fixture.platform.archive, sha256: "f".repeat(64) } }) }),
    /SHA-256/,
  );
  await assert.rejects(
    materializeFunAsrRelease({ ...fixture.options, lock: lock({ ...fixture.platform, packageRoot: "unexpected-root" }) }),
    /package root|manifest/i,
  );
});

test("materializes one verified complete portable package atomically", async (t) => {
  const fixture = await createReleaseFixture(t);
  const releaseLock = lock(fixture.platform);
  const result = await materializeFunAsrRelease({ ...fixture.options, lock: releaseLock });
  assert.equal(result.contentId, fixture.platform.manifest.sha256);
  assert.equal(result.version, releaseLock.platforms["darwin-arm64"].version);
  assert.equal(result.root, path.join(fixture.outputRoot, result.contentId));
  for (const relative of [
    "funasr",
    "funasr-nano-sidecar",
    "config.json",
    "lib/libfunasr.dylib",
    "licenses/FunASR-LICENSE.txt",
  ]) {
    assert.ok((await readFile(path.join(result.root, relative))).length > 0, relative);
  }
});

test("materializes a verified local package without reading release assets", async (t) => {
  const fixture = await createReleaseFixture(t);
  const releaseLock = lock(fixture.platform);
  const result = await materializeFunAsrRelease({
    ...fixture.options,
    lock: releaseLock,
    localPackageRoot: fixture.sourceRoot,
    localManifestPath: fixture.manifestPath,
    readAsset: async () => { throw new Error("release asset must not be read"); },
  });
  assert.equal(result.contentId, fixture.platform.manifest.sha256);
  assert.equal(await readFile(path.join(result.root, "funasr-nano-sidecar"), "utf8"), "sidecar executable");
});

test("makes every materialized macOS regular file owner-writable", async (t) => {
  const fixture = await createReleaseFixture(t);
  const library = path.join(fixture.sourceRoot, "lib", "libfunasr.dylib");
  await chmod(library, 0o444);
  const releaseLock = lock(fixture.platform);
  const result = await materializeFunAsrRelease({
    ...fixture.options,
    lock: releaseLock,
    localPackageRoot: fixture.sourceRoot,
    localManifestPath: fixture.manifestPath,
    verifyPackage: async () => undefined,
  });

  assert.notEqual((await stat(path.join(result.root, "lib", "libfunasr.dylib"))).mode & 0o200, 0);
});

test("streams a signed Windows ZIP into the platform package root", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "funasr-windows-zip-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = "catalyst-funasr";
  const files = new Map([
    ["bin/catalyst-funasr.exe", "main"],
    ["bin/nano/catalyst-funasr-nano-sidecar.exe", "sidecar"],
    ["config.json", "{}\n"],
    ["licenses/FunASR-LICENSE.txt", "license"],
  ]);
  const archive = createStoredZip(new Map(
    [...files].map(([relative, value]) => [`${packageRoot}/${relative}`, Buffer.from(value)]),
  ));
  const manifest = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    version: "0.1.0-rc.2",
    platform: "windows-x64",
    source_commit: "b".repeat(40),
    source_revision: "e".repeat(40),
    package_root: packageRoot,
    archive: {
      name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip",
      bytes: archive.length,
      sha256: sha256(archive),
    },
    files: [...files].map(([relative, value]) => ({
      path: relative,
      bytes: Buffer.byteLength(value),
      sha256: sha256(Buffer.from(value)),
    })),
  }, null, 2)}\n`);
  const signature = Buffer.from(`${JSON.stringify({
    keyId: SIGNING_KEY_ID,
    signature: sign(null, manifest, SIGNING.privateKey).toString("base64url"),
  }, null, 2)}\n`);
  const releaseLock = lock();
  releaseLock.platforms["windows-x64"] = windowsIdentity({
    packageRoot,
    archive: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/3", name: "funasr-runtime-windows-x64-0.1.0-rc.2.zip", length: archive.length, sha256: sha256(archive) },
    manifest: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/4", name: "funasr-release-manifest-windows-x64.json", length: manifest.length, sha256: sha256(manifest) },
    signature: { url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/5", name: "funasr-release-manifest-windows-x64.sig.json", length: signature.length, sha256: sha256(signature) },
  });
  const result = await materializeFunAsrRelease({
    lock: releaseLock,
    platform: "windows-x64",
    cacheRoot: path.join(root, "cache"),
    outputRoot: path.join(root, "output"),
    readAsset: async (asset) => {
      if (asset.name.endsWith(".sig.json")) return signature;
      if (asset.name.endsWith(".json")) return manifest;
      return archive;
    },
    verifyPackage: async () => undefined,
  });

  assert.equal(await readFile(path.join(result.root, "bin/catalyst-funasr.exe"), "utf8"), "main");
  assert.equal(await readFile(path.join(result.root, "bin/nano/catalyst-funasr-nano-sidecar.exe"), "utf8"), "sidecar");
});

async function createReleaseFixture(t) {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "funasr-release-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = "funasr-portable-mac-arm64";
  const sourceRoot = path.join(root, "source", packageRoot);
  const files = new Map([
    ["funasr", "main executable"],
    ["funasr-nano-sidecar", "sidecar executable"],
    ["config.json", "{}\n"],
    ["lib/libfunasr.dylib", "library"],
    ["licenses/FunASR-LICENSE.txt", "license"],
  ]);
  for (const [relative, value] of files) {
    const target = path.join(sourceRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
  }
  await chmod(path.join(sourceRoot, "funasr"), 0o755);
  await chmod(path.join(sourceRoot, "funasr-nano-sidecar"), 0o755);
  const archivePath = path.join(root, "release.tar.gz");
  await tar.create({ cwd: path.join(root, "source"), gzip: true, file: archivePath, portable: true }, [packageRoot]);
  const archive = await readFile(archivePath);
  const manifest = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    version: "0.1.0-rc.2",
    platform: "darwin-arm64",
    source_commit: "b".repeat(40),
    package_root: packageRoot,
    archive: {
      name: "funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz",
      bytes: archive.length,
      sha256: sha256(archive),
    },
    files: [...files].map(([relative, value]) => ({
      path: relative,
      bytes: Buffer.byteLength(value),
      sha256: sha256(Buffer.from(value)),
    })),
  }, null, 2)}\n`);
  const manifestPath = path.join(root, "funasr-release-manifest-darwin-arm64.json");
  await writeFile(manifestPath, manifest);
  const platform = {
    packageRoot,
    archive: {
      url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/1",
      name: "funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz",
      length: archive.length,
      sha256: sha256(archive),
    },
    manifest: {
      url: "https://api.github.com/repos/RupertLuo/catalyst-funasr-runtime-private/releases/assets/2",
      name: "funasr-release-manifest-darwin-arm64.json",
      length: manifest.length,
      sha256: sha256(manifest),
    },
  };
  const outputRoot = path.join(root, "output");
  return {
    archive,
    manifestPath,
    outputRoot,
    platform,
    sourceRoot,
    options: {
      platform: "darwin-arm64",
      cacheRoot: path.join(root, "cache"),
      outputRoot,
      token: "test-token",
      readAsset: async (asset) => asset.name.endsWith(".json") ? manifest : archive,
      verifyPackage: async () => undefined,
    },
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function createStoredZip(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, value] of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(value);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(value.length, 18);
    local.writeUInt32LE(value.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, value);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(value.length, 20);
    central.writeUInt32LE(value.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + value.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

function crc32(value) {
  let crc = 0xffffffff;
  for (const byte of value) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
