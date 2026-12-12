import assert from "node:assert/strict";
import test from "node:test";

import { registerProjectFileIpc } from "./project-file-ipc.mjs";

const CHANNELS = [
  "project-file:preview",
  "project-file:open",
  "project-file:open-with",
  "project-file:rename",
  "project-file:delete",
];

function createHarness(overrides = {}) {
  const handlers = new Map();
  const calls = { failures: [], writers: [] };
  const dependencies = {
    ipcMain: {
      handle(channel, handler) {
        assert.equal(handlers.has(channel), false);
        handlers.set(channel, handler);
      },
    },
    blockedOpenExtensions: new Set([".exe"]),
    nativeFailed(operation, code, error, authorizedPaths) {
      calls.failures.push({ operation, code, error, authorizedPaths });
      return { status: "failed", operation, code };
    },
    nativeFailure(operation, code, error, authorizedPaths) {
      calls.failures.push({ operation, code, error, authorizedPaths });
      return { operation, code };
    },
    openFileWithSystemDialog: async () => true,
    readPreview: async (filePath) => ({ kind: "text", text: filePath }),
    renameProjectEntry: async (_root, _relativePath, name) => ({ relativePath: `docs/${name}` }),
    resolveProjectEntry: async () => ({ path: "/project/docs/notes.txt" }),
    resolveProjectFile: async (_root, relativePath) => `/project/${relativePath}`,
    runHostFileWriter(operation, task) {
      calls.writers.push(operation);
      return task();
    },
    shell: {
      openPath: async () => "",
      trashItem: async () => {},
    },
    ...overrides,
  };
  registerProjectFileIpc(dependencies);
  return {
    calls,
    handlers,
    invoke(channel, request) {
      return handlers.get(channel)?.({}, request);
    },
  };
}

test("registers exactly the five project-file channels", () => {
  const { handlers } = createHarness();
  assert.deepEqual([...handlers.keys()], CHANNELS);
});

test("previews a resolved project file and preserves preview failure shape", async () => {
  const success = createHarness();
  assert.deepEqual(
    await success.invoke("project-file:preview", { root: "/project", relativePath: "notes.txt" }),
    { kind: "text", text: "/project/notes.txt" },
  );

  const failure = createHarness({
    resolveProjectFile: async () => { throw new Error("outside root"); },
  });
  assert.deepEqual(await failure.invoke("project-file:preview", {}), {
    kind: "failed",
    operation: "projectFile.preview",
    code: "project_file_preview_failed",
  });
});

test("opens allowed files while preserving blocked and host failure policies", async () => {
  const openedPaths = [];
  const success = createHarness({
    shell: {
      openPath: async (filePath) => { openedPaths.push(filePath); return ""; },
      trashItem: async () => {},
    },
  });
  assert.deepEqual(await success.invoke("project-file:open", {
    root: "/project",
    relativePath: "notes.txt",
  }), { status: "opened" });
  assert.deepEqual(openedPaths, ["/project/notes.txt"]);

  const blocked = createHarness();
  assert.deepEqual(await blocked.invoke("project-file:open", {
    root: "/project",
    relativePath: "payload.EXE",
  }), {
    status: "failed",
    operation: "projectFile.open",
    code: "project_file_open_blocked",
  });

  const hostFailure = createHarness({
    shell: { openPath: async () => "no association", trashItem: async () => {} },
  });
  assert.equal((await hostFailure.invoke("project-file:open", {
    relativePath: "notes.txt",
  })).code, "project_file_open_failed");
});

test("uses the application chooser and preserves chooser failure authorization paths", async () => {
  const selected = [];
  const success = createHarness({
    openFileWithSystemDialog: async (filePath) => { selected.push(filePath); return true; },
  });
  assert.deepEqual(await success.invoke("project-file:open-with", {
    relativePath: "notes.txt",
  }), { status: "opened" });
  assert.deepEqual(selected, ["/project/notes.txt"]);

  const failure = createHarness({ openFileWithSystemDialog: async () => false });
  assert.equal((await failure.invoke("project-file:open-with", {
    relativePath: "notes.txt",
  })).code, "project_file_open_with_failed");
  assert.deepEqual(failure.calls.failures[0].authorizedPaths, []);
});

test("runs rename and delete as host file writers", async () => {
  const trashed = [];
  const harness = createHarness({
    shell: {
      openPath: async () => "",
      trashItem: async (filePath) => { trashed.push(filePath); },
    },
  });

  assert.deepEqual(await harness.invoke("project-file:rename", {
    root: "/project",
    relativePath: "notes.txt",
    name: "guide.txt",
  }), { status: "renamed", relativePath: "docs/guide.txt" });
  assert.deepEqual(await harness.invoke("project-file:delete", {
    root: "/project",
    relativePath: "notes.txt",
  }), { status: "trashed" });
  assert.deepEqual(harness.calls.writers, ["project-file:rename", "project-file:delete"]);
  assert.deepEqual(trashed, ["/project/docs/notes.txt"]);
});

test("maps rename and delete exceptions to their established failure codes", async () => {
  const harness = createHarness({
    renameProjectEntry: async () => { throw new Error("rename failed"); },
    resolveProjectEntry: async () => { throw new Error("delete failed"); },
  });

  assert.equal((await harness.invoke("project-file:rename", {})).code, "project_file_rename_failed");
  assert.equal((await harness.invoke("project-file:delete", {})).code, "project_file_delete_failed");
  assert.deepEqual(harness.calls.writers, ["project-file:rename", "project-file:delete"]);
});
