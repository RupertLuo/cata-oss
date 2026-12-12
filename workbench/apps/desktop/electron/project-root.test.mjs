import assert from "node:assert/strict";
import test from "node:test";

import { inspectProjectRoot } from "./project-root.mjs";

test("uses the canonical directory for validation without exposing it to the renderer", async () => {
  const result = await inspectProjectRoot("/Users/test/project", {
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
    realpath: async () => "/private/Users/test/project",
  });

  assert.deepEqual(result, {
    status: "available",
    root: "/Users/test/project",
  });
});

test("reports missing and inaccessible project roots with stable codes", async () => {
  for (const [code, expected] of [["ENOENT", "project_root_missing"], ["EACCES", "project_root_denied"]]) {
    const result = await inspectProjectRoot("/Users/test/project", {
      lstat: async () => { throw Object.assign(new Error(code), { code }); },
    });
    assert.deepEqual(result, { status: "unavailable", code: expected });
  }
});

test("rejects non-directories and symlinks", async () => {
  const file = await inspectProjectRoot("/Users/test/project", {
    lstat: async () => ({ isDirectory: () => false, isSymbolicLink: () => false }),
  });
  const symlink = await inspectProjectRoot("/Users/test/project", {
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => true }),
  });

  assert.deepEqual(file, { status: "unavailable", code: "project_root_not_directory" });
  assert.deepEqual(symlink, { status: "unavailable", code: "project_root_symlink" });
});
