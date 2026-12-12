import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createEmptyProject, validateEmptyProjectName } from "./empty-project.mjs";

test("validates empty project names without allowing path traversal", () => {
  assert.equal(validateEmptyProjectName("  新项目  "), "新项目");
  for (const invalid of ["", " ", ".", "..", "../escape", "a/b", "a\\b", "CON", "name."]) {
    assert.equal(validateEmptyProjectName(invalid), null, invalid);
  }
});

test("creates one directory below Downloads without overwrite", async () => {
  const calls = [];
  const result = await createEmptyProject("/Users/test/Downloads", "  研究项目  ", {
    mkdir: async (path, options) => calls.push([path, options]),
  });

  assert.deepEqual(result, {
    status: "created",
    name: "研究项目",
    root: path.join("/Users/test/Downloads", "研究项目"),
  });
  assert.deepEqual(calls, [[path.join("/Users/test/Downloads", "研究项目"), { recursive: false }]]);
});

test("returns structured invalid, exists, and filesystem failures", async () => {
  assert.deepEqual(await createEmptyProject("/tmp", "../escape"), {
    status: "failed",
    code: "invalid_name",
  });
  assert.deepEqual(await createEmptyProject("/tmp", "existing", {
    mkdir: async () => { throw Object.assign(new Error("exists"), { code: "EEXIST" }); },
  }), {
    status: "failed",
    code: "already_exists",
  });
  assert.deepEqual(await createEmptyProject("/tmp", "denied", {
    mkdir: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
  }), {
    status: "failed",
    code: "filesystem_denied",
  });
});
