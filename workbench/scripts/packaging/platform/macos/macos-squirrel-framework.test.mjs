import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  REQUIRED_SQUIRREL_MAC_COMMIT,
  installSquirrelFramework,
} from "./macos-squirrel-framework.mjs";

const root = new URL("../../../../", import.meta.url);

test("keeps the required Squirrel commit aligned with the framework build lock", async () => {
  const frameworkBuilder = await readFile(
    new URL("scripts/packaging/platform/macos/build-macos-squirrel-framework.sh", root),
    "utf8",
  );
  const pinnedCommit = frameworkBuilder.match(
    /readonly SQUIRREL_MAC_COMMIT="([0-9a-f]{40})"/u,
  )?.[1];

  assert.equal(REQUIRED_SQUIRREL_MAC_COMMIT, pinnedCommit);
});

test("replaces Electron's Squirrel framework without flattening its symlinks", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "catalyst-squirrel-framework-"));
  const source = path.join(temp, "source", "Squirrel.framework");
  const target = path.join(temp, "app", "Contents", "Frameworks", "Squirrel.framework");
  await mkdir(path.join(source, "Versions", "A"), { recursive: true });
  await mkdir(target, { recursive: true });
  await writeFile(path.join(source, "Versions", "A", "Squirrel"), "streaming-updater");
  await symlink("A", path.join(source, "Versions", "Current"), "junction");
  await symlink(
    path.join("Versions", "Current", "Squirrel"),
    path.join(source, "Squirrel"),
    "file",
  );
  await writeFile(path.join(target, "stale"), "buffered-updater");

  await installSquirrelFramework({ appPath: path.join(temp, "app"), sourceFramework: source });

  assert.equal(
    await readFile(path.join(target, "Versions", "A", "Squirrel"), "utf8"),
    "streaming-updater",
  );
  assert.equal((await stat(path.join(target, "Squirrel"))).isFile(), true);
  await assert.rejects(readFile(path.join(target, "stale"), "utf8"), { code: "ENOENT" });
});

test("formal macOS releases build and install the pinned framework before signing", async () => {
  const [workflow, builder, releaseScript, frameworkBuilder, updateContract] = await Promise.all([
    readFile(new URL(".github/workflows/desktop-release-macos.yml", root), "utf8"),
    readFile(new URL("apps/desktop/electron-builder.config.mjs", root), "utf8"),
    readFile(new URL("scripts/release/desktop/build-macos-desktop.mjs", root), "utf8"),
    readFile(new URL("scripts/packaging/platform/macos/build-macos-squirrel-framework.sh", root), "utf8"),
    readFile(new URL("docs/400-contracts/470-desktop-update.md", root), "utf8"),
  ]);

  assert.doesNotMatch(workflow, /runs-on:\s*macos-14/u);
  assert.match(workflow, /runs-on: \[self-hosted, macOS, ARM64, catalyst-signing\]/u);
  assert.match(builder, /installSquirrelFramework/u);
  assert.match(builder, /verifyMacUpdateArchiveSize/u);
  assert.match(releaseScript, /build-macos-squirrel-framework\.sh/u);
  assert.match(releaseScript, /CATALYST_SQUIRREL_FRAMEWORK/u);
  assert.match(releaseScript, /electronPackageRoot[\s\S]*install\.js/u);
  assert.ok(
    releaseScript.indexOf('path.join(electronPackageRoot, "install.js")')
      < releaseScript.indexOf("build-macos-squirrel-framework.sh"),
    "Electron's macOS distribution must exist before the framework builder reads Squirrel",
  );
  assert.ok(
    releaseScript.indexOf("build-macos-squirrel-framework.sh")
      < releaseScript.indexOf('"electron-builder"'),
    "the streaming framework must be ready before electron-builder signs the app",
  );
  assert.match(frameworkBuilder, /readonly SQUIRREL_MAC_COMMIT="[0-9a-f]{40}"/u);
  assert.match(frameworkBuilder, /SQRLDownloader\.m/u);
  assert.match(frameworkBuilder, /clang -dynamiclib/u);
  assert.match(frameworkBuilder, /comm -23/u);
  assert.match(frameworkBuilder, /MISSING_EXPORTED_SYMBOLS/u);
  assert.match(updateContract, /发布锁定并经签名资格验证的 updater framework/u);
  assert.match(updateContract, /ShipIt 链路/u);
});
