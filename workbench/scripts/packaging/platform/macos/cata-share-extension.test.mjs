// Core packaging contract. Temporary bundle + injected compiler/signer;
// does not prove signed installation, sandbox access or WeChat interoperability.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCataShareExtension, shareExtensionConfiguration } from "./cata-share-extension.mjs";

test("production identity survives releases while development belongs to the canonical worktree", () => {
  const a = shareExtensionConfiguration({ production: false, repositoryRoot: "/work/a" });
  const b = shareExtensionConfiguration({ production: false, repositoryRoot: "/work/b" });
  assert.notEqual(a.bundleIdentifier, b.bundleIdentifier);
  assert.notEqual(a.relativeInboxPath, b.relativeInboxPath);
  assert.deepEqual(shareExtensionConfiguration({ production: true, repositoryRoot: "/work/a" }), shareExtensionConfiguration({ production: true, repositoryRoot: "/work/b" }));
});

test("embeds sandboxed extension with matching inbox config and signs it before returning", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cata-share-build-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = path.join(root, "Cata.app");
  await mkdir(path.join(appPath, "Contents/Resources"), { recursive: true });
  const calls = [];
  const configuration = await buildCataShareExtension({ appPath, repositoryRoot: root, version: "0.2.20", production: false, run: async (...args) => { calls.push(args); } });
  const plist = await readFile(path.join(appPath, "Contents/PlugIns/CataShare.appex/Contents/Info.plist"), "utf8");
  assert.ok(plist.includes(configuration.relativeInboxPath));
  assert.ok(plist.includes("com.apple.share-services"));
  assert.deepEqual(JSON.parse(await readFile(path.join(appPath, "Contents/Resources/cata-share.json"), "utf8")), configuration);
  const entitlements = await readFile(path.join(root, "apps/desktop/build/macos-share/entitlements.plist"), "utf8");
  assert.match(entitlements, /app-sandbox/u);
  assert.doesNotMatch(entitlements, /network|\.codex|xinWeChat/u);
  assert.equal(calls[0][0], "/usr/bin/xcrun");
  assert.ok(calls[0][1].includes("_NSExtensionMain"));
  assert.equal(calls[1][0], "/usr/bin/codesign");
  assert.ok(calls[2][1].includes("--verify"));
});

test("production rejects absent signing identity before creating a bundle", async () => {
  await assert.rejects(buildCataShareExtension({ production: true, identity: "-" }), /signing identity/u);
});
