import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { materializeSafeFileSymlinks } from "../materialize-runtime-symlinks.mjs";

async function withFixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-runtime-links-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function createSymlinkOrSkip(context, target, link) {
  try {
    await symlink(target, link, "file");
    return true;
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) {
      context.skip("file symlinks require an elevated Windows test process");
      return false;
    }
    throw error;
  }
}

test("materializes a safe relative file symlink as an ordinary executable file", async (context) => {
  await withFixture(async (root) => {
    await mkdir(path.join(root, "bin"), { recursive: true });
    await mkdir(path.join(root, "lib"), { recursive: true });
    const target = path.join(root, "lib", "cli.js");
    const link = path.join(root, "bin", "cli");
    await writeFile(target, "#!/usr/bin/env node\n", "utf8");
    await chmod(target, 0o755);
    if (!await createSymlinkOrSkip(context, "../lib/cli.js", link)) return;

    const result = await materializeSafeFileSymlinks(root);

    assert.deepEqual(result, ["bin/cli"]);
    assert.equal((await lstat(link)).isSymbolicLink(), false);
    assert.equal((await lstat(link)).isFile(), true);
    assert.equal(await readFile(link, "utf8"), "#!/usr/bin/env node\n");
    if (process.platform !== "win32") assert.equal((await lstat(link)).mode & 0o111, 0o111);
  });
});

test("rejects a relative symlink that escapes the Runtime root", async (context) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "catalyst-runtime-links-parent-"));
  try {
    const root = path.join(parent, "runtime");
    await mkdir(root);
    await writeFile(path.join(parent, "outside"), "secret", "utf8");
    const link = path.join(root, "escape");
    if (!await createSymlinkOrSkip(context, "../outside", link)) return;

    await assert.rejects(
      materializeSafeFileSymlinks(root),
      /escapes the Runtime root/u,
    );
    assert.equal((await lstat(link)).isSymbolicLink(), true);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("rejects a directory symlink instead of recursively copying it", async (context) => {
  await withFixture(async (root) => {
    await mkdir(path.join(root, "target"));
    const link = path.join(root, "directory-link");
    try {
      await symlink("target", link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) {
        context.skip("directory symlinks require an elevated Windows test process");
        return;
      }
      throw error;
    }

    await assert.rejects(
      materializeSafeFileSymlinks(root),
      process.platform === "win32" ? /absolute symbolic link|directory symbolic link/u : /directory symbolic link/u,
    );
  });
});

test("the macOS document Runtime invokes safe symlink materialization", async () => {
  const source = await readFile(new URL("../../macos/prepare-document-runtime.sh", import.meta.url), "utf8");
  assert.match(source, /materialize-runtime-symlinks\.mjs/u);
  assert.match(source, /"\$stage_root\/node"/u);
});

test("the macOS Runtime release materializes every component after Python staging", async () => {
  const source = await readFile(new URL("../build-runtime-release.sh", import.meta.url), "utf8");
  const pythonStage = source.indexOf("prepare-python-runtime.sh");
  const materializeAll = source.indexOf('materialize-runtime-symlinks.mjs" "$stage/runtime"');

  assert.notEqual(pythonStage, -1, "Python Runtime staging must remain part of the release");
  assert.notEqual(materializeAll, -1, "the complete staged Runtime must be materialized");
  assert.ok(
    materializeAll > pythonStage,
    "symlink materialization must run after Python has added its launchers",
  );
});
