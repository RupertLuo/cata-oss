import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createPlatformReleaseInventory,
  expectedDesktopRelease,
  hashReleaseAssets,
  reconcileReleaseAssets,
  validateWindowsInstallVerifierResult,
} from "./desktop-release-manifest.mjs";
import {
  uploadDesktopReleaseAssets,
} from "./upload-desktop-release-assets.mjs";

const version = "9.9.9";
const tag = `desktop-v${version}`;
const commit = "c".repeat(40);
const runtimeLockDigest = "d".repeat(64);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("expected Desktop release names the exact two-platform immutable contract", () => {
  const expected = expectedDesktopRelease({ version, tag, commit, runtimeLockDigest });
  assert.equal(expected.schemaVersion, 1);
  assert.equal(expected.version, version);
  assert.equal(expected.tag, tag);
  assert.equal(expected.commit, commit);
  assert.equal(expected.runtimeLockDigest, runtimeLockDigest);
  assert.deepEqual(Object.keys(expected.platforms).sort(), ["darwin-arm64", "windows-x64"]);
  assert.deepEqual(expected.platforms["windows-x64"], {
    assets: [
      "Cata-9.9.9-x64-setup.exe",
      "Cata-9.9.9-x64-setup.exe.blockmap",
      "latest.yml",
      "windows-authenticode-report.json",
      "desktop-build-provenance.json",
      "windows-install-verifier-result.json",
    ],
    updater: [
      "Cata-9.9.9-x64-setup.exe",
      "Cata-9.9.9-x64-setup.exe.blockmap",
      "latest.yml",
    ],
    evidence: [
      "windows-authenticode-report.json",
      "desktop-build-provenance.json",
      "windows-install-verifier-result.json",
    ],
    inventory: "desktop-release-assets-windows-x64.json",
  });
  assert.deepEqual(expected.platforms["darwin-arm64"], {
    assets: [
      "Cata-9.9.9-arm64.dmg",
      "Cata-9.9.9-arm64.zip",
      "Cata-9.9.9-arm64.zip.blockmap",
      "latest-mac.yml",
      "macos-signing-notarization-report.json",
    ],
    updater: [
      "Cata-9.9.9-arm64.zip",
      "Cata-9.9.9-arm64.zip.blockmap",
      "latest-mac.yml",
    ],
    evidence: ["macos-signing-notarization-report.json"],
    inventory: "desktop-release-assets-darwin-arm64.json",
  });
  assert.equal(JSON.stringify(expected).includes("sha256"), false);
  assert.equal(JSON.stringify(expected).includes("length"), false);
});

test("Windows install-verifier evidence is path-free and fail-closed", () => {
  const identity = {
    installerSha256: "a".repeat(64),
    version,
    sourceCommit: commit,
  };
  const result = {
    schemaVersion: 2,
    requestId: "0198ce4f-e1a2-7f1b-8a0c-001122334455",
    ...identity,
    status: "success",
    code: "CAT-INSTALL-VERIFY-OK",
    phase: "completed",
    startedAt: "2026-08-14T04:40:00.000Z",
    completedAt: "2026-08-14T04:41:00.000Z",
  };
  assert.equal(validateWindowsInstallVerifierResult(result, identity), result);
  for (const invalid of [
    { ...result, schemaVersion: 1 },
    { ...result, status: "failure" },
    { ...result, code: "CAT-INSTALL-VERIFY-FAILED" },
    { ...result, phase: "installing" },
    { ...result, installerSha256: "b".repeat(64) },
    { ...result, version: "9.9.8" },
    { ...result, sourceCommit: "e".repeat(40) },
    { ...result, installerPath: "C:\\sensitive\\setup.exe" },
    { ...result, completedAt: "2026-08-14T04:39:00.000Z" },
  ]) {
    assert.throws(
      () => validateWindowsInstallVerifierResult(invalid, identity),
      /install-verifier result/u,
    );
  }
});

test("Windows-only Desktop release excludes every macOS asset and inventory", () => {
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest,
    releaseStatus: "windows-complete",
  });
  assert.equal(expected.releaseStatus, "windows-complete");
  assert.deepEqual(Object.keys(expected.platforms), ["windows-x64"]);
  assert.equal(JSON.stringify(expected).includes("darwin"), false);
  assert.equal(JSON.stringify(expected).includes("latest-mac.yml"), false);
});

test("hashReleaseAssets produces a stable exact byte inventory", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-release-assets-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "b.bin"), "second");
  await writeFile(path.join(root, "a.bin"), "first");
  const assets = await hashReleaseAssets({ root, names: ["b.bin", "a.bin"] });
  assert.deepEqual(assets, [
    { name: "a.bin", length: 5, sha256: sha256("first"), sha512: createHash("sha512").update("first").digest("base64") },
    { name: "b.bin", length: 6, sha256: sha256("second"), sha512: createHash("sha512").update("second").digest("base64") },
  ]);
  await assert.rejects(
    hashReleaseAssets({ root, names: ["a.bin", "missing.bin"] }),
    /missing release asset/i,
  );
});

test("platform inventory binds actual hashes to the expected release identity", () => {
  const expected = expectedDesktopRelease({ version, tag, commit, runtimeLockDigest });
  const assets = [{ name: "latest.yml", length: 10, sha256: "a".repeat(64) }];
  assert.deepEqual(createPlatformReleaseInventory({
    expected,
    platform: "windows-x64",
    assets,
  }), {
    schemaVersion: 1,
    platform: "windows-x64",
    version,
    tag,
    commit,
    runtimeLockDigest,
    assets,
  });
});

test("release reconciliation reuses exact assets and uploads only missing assets", () => {
  const expected = [
    { name: "a.bin", length: 5, sha256: "a".repeat(64) },
    { name: "b.bin", length: 6, sha256: "b".repeat(64) },
  ];
  assert.deepEqual(reconcileReleaseAssets({
    expected,
    remoteAssets: [{ name: "a.bin", size: 5, digest: `sha256:${"a".repeat(64)}` }],
  }), {
    upload: [expected[1]],
    reused: [expected[0]],
  });
  assert.deepEqual(reconcileReleaseAssets({
    expected,
    remoteAssets: expected.map((asset) => ({
      name: asset.name,
      size: asset.length,
      digest: `sha256:${asset.sha256}`,
    })),
  }), { upload: [], reused: expected });
});

test("release reconciliation fails closed on wrong or unverifiable existing bytes", () => {
  const expected = [{ name: "a.bin", length: 5, sha256: "a".repeat(64) }];
  for (const remoteAssets of [
    [{ name: "a.bin", size: 6, digest: `sha256:${"a".repeat(64)}` }],
    [{ name: "a.bin", size: 5, digest: `sha256:${"b".repeat(64)}` }],
    [{ name: "a.bin", size: 5, digest: null }],
  ]) {
    assert.throws(() => reconcileReleaseAssets({ expected, remoteAssets }), /existing release asset/i);
  }
  assert.throws(() => reconcileReleaseAssets({
    expected,
    remoteAssets: [{
      name: "desktop-release-manifest.json",
      size: 1,
      digest: `sha256:${"f".repeat(64)}`,
    }],
  }), /unexpected reserved release asset/i);
});

test("direct uploader resumes matching assets and never overwrites", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-release-upload-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "existing.bin"), "same");
  await writeFile(path.join(root, "missing.bin"), "new");
  const existingDigest = sha256("same");
  const missingDigest = sha256("new");
  let uploaded = false;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    if (String(url).includes("uploads.github.com")) {
      assert.equal(new URL(url).searchParams.get("name"), "missing.bin");
      assert.equal(options.method, "POST");
      assert.equal(options.headers["content-length"], "3");
      uploaded = true;
      return new Response(JSON.stringify({
        name: "missing.bin", size: 3,
      }), { status: 201 });
    }
    return new Response(JSON.stringify({
      id: 42,
      draft: true,
      prerelease: true,
      assets: [
        { name: "existing.bin", size: 4, digest: `sha256:${existingDigest}` },
        ...(uploaded ? [{ name: "missing.bin", size: 3, digest: `sha256:${missingDigest}` }] : []),
      ],
    }), { status: 200 });
  };
  const result = await uploadDesktopReleaseAssets({
    repository: "RupertLuo/catalyst-workbench-private",
    tag,
    releaseId: 42,
    files: [path.join(root, "existing.bin"), path.join(root, "missing.bin")],
    token: "token",
    fetchImpl,
  });
  assert.deepEqual(result.uploaded, ["missing.bin"]);
  assert.deepEqual(result.reused, ["existing.bin"]);
  assert.equal(calls.filter(({ method }) => method === "POST").length, 1);
  assert.equal(calls.filter(({ method }) => method === "GET")
    .every(({ url }) => url.includes("/releases/42")), true);
  assert.equal(calls.some(({ url }) => url.includes("/releases/tags/")), false);
  assert.equal(calls.some(({ url }) => url.includes("clobber")), false);
});

test("direct uploader reconciles before retrying an ambiguous failed upload", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-release-ambiguous-upload-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "asset.bin"), "saved");
  const digest = sha256("saved");
  let stored = false;
  let uploads = 0;
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes("uploads.github.com")) {
      uploads += 1;
      stored = true;
      return new Response("upstream timeout", { status: 502 });
    }
    return new Response(JSON.stringify({
      id: 42,
      tag_name: tag,
      draft: true,
      prerelease: true,
      assets: stored
        ? [{ name: "asset.bin", size: 5, digest: `sha256:${digest}` }]
        : [],
    }), { status: 200 });
  };
  const result = await uploadDesktopReleaseAssets({
    repository: "RupertLuo/catalyst-workbench-private",
    tag,
    releaseId: 42,
    files: [path.join(root, "asset.bin")],
    token: "token",
    fetchImpl,
    wait: async () => {},
    retryDelaysMs: [0],
  });
  assert.deepEqual(result.uploaded, []);
  assert.deepEqual(result.reused, ["asset.bin"]);
  assert.equal(uploads, 1);
});

test("publisher adapters contain no release creation, editing, or clobber", async () => {
  const rootUrl = new URL("../../../", import.meta.url);
  const sources = await Promise.all([
    readFile(new URL("scripts/release/github/publish-windows-release.mjs", rootUrl), "utf8"),
    readFile(new URL("scripts/release/github/publish-macos-release.mjs", rootUrl), "utf8"),
  ]);
  for (const source of sources) {
    assert.match(source, /uploadDesktopReleaseAssets/u);
    assert.doesNotMatch(source, /release", "create/u);
    assert.doesNotMatch(source, /release", "edit/u);
    assert.doesNotMatch(source, /--clobber/u);
  }
});

test("GitHub release preparation verifies the exact tag commit and creates one draft", async () => {
  const source = await readFile(
    new URL("./prepare-desktop-github-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /"rev-list", "-n", "1", `refs\/tags\/\$\{tag\}`/u);
  assert.match(source, /"--target", commit/u);
  assert.match(source, /"--draft", "--prerelease"/u);
  assert.match(source, /desktop-release-expected\.json/u);
  assert.match(source, /draftReleaseId: release\.databaseId/u);
  assert.match(source, /releaseId: release\.databaseId/u);
  assert.match(source, /uploadDesktopReleaseAssets/u);
  assert.doesNotMatch(source, /--clobber/u);
});
