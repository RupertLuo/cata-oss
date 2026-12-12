import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readJson(relativePath) {
  return JSON.parse(readFileSync(path.join(repoRoot, relativePath), "utf8"));
}

test("macOS document runtime matches the locked Windows tool versions", () => {
  const windows = readJson("packaging/windows/document-runtime.lock.json");
  const mac = readJson("packaging/macos/document-runtime.lock.json");

  assert.equal(mac.schema_version, 1);
  assert.equal(mac.platform, "macos");
  assert.equal(mac.node.version, "24.14.0");
  assert.equal(mac.pandoc.version, "3.10");
  assert.equal(
    mac.node.arm64.sha256,
    "a1a54f46a750d2523d628d924aab61758a51c9dad3e0238beb14141be9615dd3",
  );
  assert.equal(
    mac.node.x64.sha256,
    "f2879eb810e25993a0578e5d878930266fd2eafcffe9f2839b3d8db354d4879e",
  );
  assert.equal(
    mac.pandoc.arm64.sha256,
    "d9cad01d96ae774a0dc8c8c45bb1ad3e4c5ff2cc2e24f45958f5f9b7974aee34",
  );
  assert.equal(
    mac.pandoc.x64.sha256,
    "6334f4d9af7c9e37e761dfad56fa5507685f6d29724ebf31c4be6d5c654a3161",
  );
  assert.equal(windows.node.version, mac.node.version);
  assert.equal(windows.pandoc.version, mac.pandoc.version);
  assert.ok(!Object.hasOwn(windows, "officecli"));
  assert.ok(!Object.hasOwn(mac, "officecli"));
});

test("all macOS artifacts use immutable HTTPS URLs and SHA-256 digests", () => {
  const lock = readJson("packaging/macos/document-runtime.lock.json");
  const artifacts = [
    lock.node.arm64,
    lock.node.x64,
    lock.pandoc.arm64,
    lock.pandoc.x64,
    {
      url: lock.pandoc.license_url,
      sha256: lock.pandoc.license_sha256,
    },
    {
      url: lock.pandoc.copyright_url,
      sha256: lock.pandoc.copyright_sha256,
    },
  ];

  for (const artifact of artifacts) {
    assert.match(artifact.url, /^https:\/\//);
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
  }
});

test("macOS runtime generator emits the validator contract", () => {
  const script = readFileSync(
    path.join(repoRoot, "scripts/macos/prepare-document-runtime.sh"),
    "utf8",
  );

  assert.match(script, /"schema_version": 1/);
  assert.doesNotMatch(script, /"schemaVersion": 1/);
  assert.match(script, /"platform": "darwin-\$arch"/);
  assert.match(script, /"pandoc": \{/);
  assert.doesNotMatch(script, /officecli/i);
  assert.doesNotMatch(script, /"platform": "macos-\$arch"/);
});

test("macOS document runtime retries transient HTTPS failures", () => {
  const script = readFileSync(
    path.join(repoRoot, "scripts/macos/prepare-document-runtime.sh"),
    "utf8",
  );

  assert.match(script, /--connect-timeout 30/);
  assert.match(script, /--retry 5/);
  assert.match(script, /--retry-delay 2/);
  assert.match(script, /--retry-all-errors/);
});
