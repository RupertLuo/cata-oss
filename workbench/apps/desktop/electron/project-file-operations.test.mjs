import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  renameProjectEntry,
  resolveProjectEntry,
} from "./project-file-operations.mjs";

test("resolves real project entries without allowing traversal or symlinks", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "catalyst-project-files-"));
  const root = path.join(parent, "project");
  await mkdir(root);
  await writeFile(path.join(root, "notes.txt"), "notes");
  await writeFile(path.join(parent, "outside.txt"), "outside");
  await symlink(path.join(parent, "outside.txt"), path.join(root, "linked.txt"));

  const resolved = await resolveProjectEntry(root, "notes.txt");
  assert.equal(resolved.path, await realpath(path.join(root, "notes.txt")));
  await assert.rejects(resolveProjectEntry(root, "../outside.txt"));
  await assert.rejects(resolveProjectEntry(root, "linked.txt"));
});

test("renames within the same directory and never overwrites an existing entry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-project-rename-"));
  await writeFile(path.join(root, "notes.txt"), "notes");
  await writeFile(path.join(root, "existing.txt"), "existing");

  const renamed = await renameProjectEntry(root, "notes.txt", "guide.txt");
  assert.equal(renamed.relativePath, "guide.txt");
  assert.equal(await readFile(path.join(root, "guide.txt"), "utf8"), "notes");
  await assert.rejects(renameProjectEntry(root, "guide.txt", "../escape.txt"));
  await assert.rejects(renameProjectEntry(root, "guide.txt", "existing.txt"));
  assert.equal(await readFile(path.join(root, "existing.txt"), "utf8"), "existing");
});
