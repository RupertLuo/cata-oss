import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateDevelopmentLocks } from "./development-locks.mjs";

const VALID_HASH = "a".repeat(64);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function write(root, relativePath, content) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function createFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "catalyst-development-locks-"));
  write(root, ".node-version", "24.14.0\n");
  write(root, "package.json", json({ packageManager: "pnpm@11.7.0" }));
  write(root, "rust-toolchain.toml", '[toolchain]\nchannel = "1.95.0"\n');
  const identity = {
    catalystPackageVersion: "0.1.0",
    codexRevision: "b".repeat(40),
    privateProtocolVersion: 37,
    schemaDigest: VALID_HASH,
  };
  const runtimeAsset = {
    url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/1",
    length: 10,
    sha256: VALID_HASH,
  };
  const runtimeIdentity = {
    releaseTag: "runtime-v0.1.0-dev.20",
    runtimeVersion: "0.1.0-dev.20",
    catalystPackageVersion: identity.catalystPackageVersion,
    codexRevision: identity.codexRevision,
    privateSkillBundleFormat: 3,
    privateProtocolVersion: identity.privateProtocolVersion,
    protocolSchemaDigest: identity.schemaDigest,
    sourceCommit: "c".repeat(40),
    archive: runtimeAsset,
    manifest: runtimeAsset,
    signature: runtimeAsset,
  };
  write(root, "runtime/runtime-release.lock.json", json({
    schemaVersion: 3,
    signingKeyId: "runtime-key",
    signingPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nkey\n-----END PUBLIC KEY-----\n",
    platforms: {
      "windows-x64": runtimeIdentity,
      "darwin-arm64": structuredClone(runtimeIdentity),
      "darwin-x64": structuredClone(runtimeIdentity),
    },
  }));
  write(root, "runtime/skill-release.lock.json", json({
    schemaVersion: 1,
    bundleFormatVersion: 3,
    minimumAppServerVersion: "0.1.0",
    maximumAppServerVersion: "0.1.0",
    minimumPrivateProtocolVersion: 37,
    maximumPrivateProtocolVersion: 40,
  }));
  write(root, "runtime/funasr-release.lock.json", json({
    schemaVersion: 3,
    signingKeyId: "runtime-release-root-2026-01",
    signingPublicKeyPem: "public key",
    platforms: {
      "windows-x64": {
        releaseTag: "v0.1.0-rc.4",
        version: "0.1.0-rc.4",
        sourceCommit: "e".repeat(40),
        packageRoot: "catalyst-funasr",
        sourceRevision: "d".repeat(40),
        archive: { sha256: VALID_HASH },
        manifest: { sha256: VALID_HASH },
        signature: { sha256: VALID_HASH },
      },
      "darwin-arm64": {
        releaseTag: "v0.1.0-rc.2",
        version: "0.1.0-rc.2",
        sourceCommit: "c".repeat(40),
        packageRoot: "funasr-portable-mac-arm64",
        archive: { sha256: VALID_HASH },
        manifest: { sha256: VALID_HASH },
      },
    },
  }));
  for (const relativePath of [
    "runtime/protocol-lock.json",
    "runtime/protocol/json/manifest.json",
    "runtime/protocol/typescript/manifest.json",
  ]) {
    write(root, relativePath, json(identity));
  }
  return root;
}

function withFixture(run) {
  const root = createFixture();
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function replace(root, relativePath, before, after) {
  const target = path.join(root, relativePath);
  writeFileSync(target, readFileSync(target, "utf8").replace(before, after));
}

test("accepts exact local tool and Release locks without submodules", () => {
  withFixture((root) => assert.deepEqual(validateDevelopmentLocks(root), []));
});

test("rejects Node, pnpm, and Rust drift", () => {
  withFixture((root) => {
    replace(root, ".node-version", "24.14.0", "24.13.0");
    replace(root, "package.json", "pnpm@11.7.0", "pnpm@11.8.0");
    replace(root, "rust-toolchain.toml", "1.95.0", "1.94.0");
    assert.deepEqual(validateDevelopmentLocks(root), [
      "NODE_VERSION_MISMATCH", "PNPM_VERSION_MISMATCH", "RUST_VERSION_MISMATCH",
    ]);
  });
});

test("rejects protocol identity drift from the Runtime Release lock", () => {
  withFixture((root) => {
    replace(root, "runtime/protocol/json/manifest.json", VALID_HASH, "c".repeat(64));
    assert.deepEqual(validateDevelopmentLocks(root), ["PROTOCOL_IDENTITY_MISMATCH"]);
  });
});

test("returns stable missing-file errors", () => {
  withFixture((root) => {
    rmSync(path.join(root, ".node-version"));
    assert.deepEqual(validateDevelopmentLocks(root), ["NODE_VERSION_MISSING"]);
  });
});

test("requires hash-pinned macOS and signed Windows FunASR release locks", () => {
  withFixture((root) => {
    rmSync(path.join(root, "runtime/funasr-release.lock.json"));
    assert.deepEqual(validateDevelopmentLocks(root), ["FUNASR_RELEASE_LOCK_MISSING"]);
  });
  withFixture((root) => {
    replace(root, "runtime/funasr-release.lock.json", VALID_HASH, "bad");
    assert.deepEqual(validateDevelopmentLocks(root), ["FUNASR_RELEASE_LOCK_INVALID"]);
  });
});

test("protocol sync and check select the host Runtime platform identity", () => {
  for (const script of ["sync-protocol.ps1", "check-protocol.ps1"]) {
    const source = readFileSync(path.join(repositoryRoot, "scripts/protocol", script), "utf8");
    assert.match(source, /Get-RuntimePlatformName/u);
    assert.match(source, /runtime-release-lock\.mjs/u);
    assert.doesNotMatch(source, /releaseLock\.codexRevision/u);
  }
});

test("protocol lock validator rejects mixed and unknown Runtime fields", () => {
  withFixture((root) => {
    const validator = path.join(repositoryRoot, "scripts", "runtime-release-lock.mjs");
    const lockPath = path.join(root, "runtime/runtime-release.lock.json");
    const valid = spawnSync(process.execPath, [
      validator, "--lock", lockPath, "--platform", "windows-x64",
    ], { encoding: "utf8" });
    assert.equal(valid.status, 0, valid.stderr);

    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    lock.runtimeVersion = "0.1.0-dev.19";
    write(root, "runtime/runtime-release.lock.json", json(lock));
    const invalid = spawnSync(process.execPath, [
      validator, "--lock", lockPath, "--platform", "windows-x64",
    ], { encoding: "utf8" });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /schema/u);
  });
});
