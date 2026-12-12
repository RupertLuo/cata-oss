import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveExistingEntry, resolveReadableFile } from "./readable-file.mjs";

test("resolves a workspace file outside the data root", async () => {
  // A ProjectRoot conversation runs in the user's own project directory, so the file a chat link
  // points at is routinely nowhere near the app's data root. Confining reads there broke every
  // project conversation's preview with "无法读取文件内容".
  const project = await mkdtemp(path.join(os.tmpdir(), "catalyst-readable-project-"));
  const report = path.join(project, "报告.md");
  await writeFile(report, "# 报告");

  const resolved = await resolveReadableFile(report);
  assert.equal(resolved.canonical, await realpath(report));
  assert.equal(resolved.size, Buffer.byteLength("# 报告"));
});

test("refuses relative paths, directories, and symlinks", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "catalyst-readable-"));
  const directory = path.join(parent, "folder");
  await mkdir(directory);
  await writeFile(path.join(parent, "secret.txt"), "secret");
  const link = path.join(parent, "link.txt");
  await symlink(path.join(parent, "secret.txt"), link);

  await assert.rejects(resolveReadableFile("报告.md"), /absolute/);
  await assert.rejects(resolveReadableFile(directory), /regular file/);
  // A symlink planted inside a workspace must not redirect the read somewhere else, and it is
  // refused before the regular-file check so `file:copy-path` rejects it for folders too.
  await assert.rejects(resolveReadableFile(link), /not a file or directory/);
  await assert.rejects(resolveExistingEntry(link), /not a file or directory/);
  await assert.rejects(resolveExistingEntry("报告.md"), /absolute/);
  assert.equal((await resolveExistingEntry(directory)).isFile, false);
  await assert.rejects(resolveReadableFile(""), /absolute/);
});
