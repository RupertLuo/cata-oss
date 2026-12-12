// Boundary: Electron desktop-host project-directory creation tests.

import assert from "node:assert/strict";
import test from "node:test";

import { createProjectDirectory } from "./project-directory.mjs";

test("creates and canonicalizes the selected project directory", async () => {
  const calls = [];
  const result = await createProjectDirectory({
    canonicalize: async (value) => `${value}-canonical`,
    makeDirectory: async (...args) => calls.push(args),
    showSaveDialog: async () => ({ canceled: false, filePath: "/workspace/New Project" }),
  });

  assert.deepEqual(calls, [["/workspace/New Project", { recursive: false }]]);
  assert.deepEqual(result, { status: "created", root: "/workspace/New Project-canonical" });
});

test("returns cancellation without touching the filesystem", async () => {
  let touched = false;
  const result = await createProjectDirectory({
    makeDirectory: async () => { touched = true; },
    showSaveDialog: async () => ({ canceled: true }),
  });

  assert.equal(touched, false);
  assert.deepEqual(result, { status: "cancelled" });
});

test("returns a stable error when the selected directory already exists", async () => {
  const result = await createProjectDirectory({
    makeDirectory: async () => { throw Object.assign(new Error("exists"), { code: "EEXIST" }); },
    showSaveDialog: async () => ({ canceled: false, filePath: "/workspace/existing" }),
  });

  assert.deepEqual(result, { status: "failed", code: "project_directory_exists" });
});
