// Boundary: Electron project/workspace capability composition tests.

import assert from "node:assert/strict";
import test from "node:test";

import { registerProjectWorkspaceIpc } from "./project-workspace-ipc.mjs";

const PROJECT_FILE_CHANNELS = [
  "project-file:preview",
  "project-file:open",
  "project-file:open-with",
  "project-file:rename",
  "project-file:delete",
];
const CHANNELS = [
  "dialog:pick-directory",
  "project:create-empty",
  "project:inspect-root",
  "dialog:create-project-directory",
  "dialog:pick-ppt-pro-files",
  "ppt-pro:import-local-file",
  "ppt-pro:release-file",
  "project:show-in-folder",
  ...PROJECT_FILE_CHANNELS,
  "workspace-file:read-bytes",
  "workspace-file:open",
  "workspace-file:open-with",
  "workspace-file:rename",
  "workspace-file:delete",
];
const TARGET = { type: "project", projectId: "project-1" };

function createHarness(overrides = {}) {
  const handlers = new Map();
  const calls = {
    failed: [],
    projectFailures: [],
    projectFileDependencies: null,
    ppt: [],
    shown: [],
    trashed: [],
    writers: [],
  };
  const openWith = overrides.openFileWithSystemDialog ?? (async () => true);
  const operations = {
    createEmptyProject: async (downloadsPath, name, dependencies) => {
      if (overrides.failProjectOperations) {
        return dependencies.reportFailure("empty_failed", "empty failed", new Error("empty"));
      }
      return { status: "created", root: `${downloadsPath}/${name}` };
    },
    createProjectDirectory: async (dependencies) => {
      if (overrides.failProjectOperations) {
        return dependencies.reportFailure(
          "directory_failed",
          "directory failed",
          new Error("directory"),
          ["/selected"],
        );
      }
      return { status: "created", root: "/selected" };
    },
    createPptProFileImportHandlers: (dependencies) => ({
      pickFiles: async (request) => {
        calls.ppt.push(["pick", request, dependencies]);
        return ["picked"];
      },
      importLocalFile: async (request) => {
        calls.ppt.push(["local", request, dependencies]);
        return "local";
      },
      releaseFile: async (request) => {
        calls.ppt.push(["release", request, dependencies]);
        return "released";
      },
    }),
    inspectProjectRoot: async (root, dependencies) => {
      if (overrides.failProjectOperations) {
        return dependencies.reportFailure(
          "inspect_failed",
          "inspect failed",
          new Error("inspect"),
          [root],
        );
      }
      return { status: "available", root };
    },
    registerProjectFileIpc: (dependencies) => {
      calls.projectFileDependencies = dependencies;
      for (const channel of PROJECT_FILE_CHANNELS) {
        dependencies.ipcMain.handle(channel, () => channel);
      }
    },
    renameProjectEntry: async (_root, _relativePath, name) => ({
      relativePath: `docs/${name}`,
    }),
    resolveAuthorizedWorkspaceRoot: async (_target, request) => {
      assert.equal(request, overrides.localBackendRequest);
      return "/workspace";
    },
    resolveProjectEntry: async (root, relativePath) => ({
      kind: overrides.nonFile ? "directory" : "file",
      path: `${root}/${relativePath}`,
    }),
    createRequestId: () => "request-1",
    ...overrides.operations,
  };
  const dependencies = {
    blockedOpenExtensions: new Set([".exe"]),
    downloadsPath: "/downloads",
    fileSystem: {
      lstat: async () => ({
        isDirectory: () => true,
        isSymbolicLink: () => false,
        size: overrides.fileSize ?? 4,
      }),
      readFile: async () => Buffer.from("data"),
      realpath: async (value) => `/canonical${value}`,
    },
    ipcMain: {
      handle(channel, handler) {
        assert.equal(handlers.has(channel), false, channel);
        handlers.set(channel, handler);
      },
    },
    localBackendRequest: overrides.localBackendRequest,
    maxFilePreviewBytes: 8,
    mimeTypeFor: () => "text/plain",
    nativeFailed(operation, code, error, authorizedPaths) {
      calls.failed.push({ operation, code, error, authorizedPaths });
      return { status: "failed", code };
    },
    nativeFailure(operation, code) {
      return { operation, code };
    },
    openFileWithSystemDialog: openWith,
    readPreview: async () => ({ kind: "text" }),
    reportProjectFailure(operation, code, message, error, authorizedPaths) {
      calls.projectFailures.push({ operation, code, message, error, authorizedPaths });
      return { status: "failed", code };
    },
    runHostFileWriter(operation, task) {
      calls.writers.push(operation);
      return task();
    },
    shell: {
      openPath: async () => overrides.openPathError ?? "",
      showItemInFolder: (filePath) => calls.shown.push(filePath),
      trashItem: async (filePath) => calls.trashed.push(filePath),
    },
    showOpenDialog: async () => overrides.openDialogResult
      ?? { canceled: false, filePaths: ["/selected"] },
    showSaveDialog: async () => ({ canceled: false, filePath: "/selected" }),
    operations,
  };
  registerProjectWorkspaceIpc(dependencies);
  return {
    calls,
    handlers,
    invoke(channel, request) {
      return handlers.get(channel)?.({}, request);
    },
  };
}

test("registers one project/workspace capability owner and composes project-file IPC", () => {
  const harness = createHarness();
  assert.deepEqual([...harness.handlers.keys()], CHANNELS);
  assert.equal(harness.calls.projectFileDependencies.ipcMain.handle instanceof Function, true);
  assert.equal(harness.calls.projectFileDependencies.blockedOpenExtensions.has(".exe"), true);
  assert.equal(harness.calls.projectFileDependencies.openFileWithSystemDialog instanceof Function, true);
});

test("preserves project selection, writer gates, failure reporting, and canonical reveal", async () => {
  const harness = createHarness();
  assert.equal(await harness.invoke("dialog:pick-directory"), "/selected");
  assert.deepEqual(await harness.invoke("project:create-empty", { name: "Research" }), {
    status: "created",
    root: "/downloads/Research",
  });
  assert.deepEqual(await harness.invoke("project:inspect-root", { root: "/project" }), {
    status: "available",
    root: "/project",
  });
  assert.deepEqual(await harness.invoke("dialog:create-project-directory"), {
    status: "created",
    root: "/selected",
  });
  assert.deepEqual(await harness.invoke("project:show-in-folder", { root: "/project" }), {
    status: "shown",
  });
  assert.deepEqual(harness.calls.shown, ["/canonical/project"]);
  assert.deepEqual(harness.calls.writers, [
    "project:create-empty",
    "dialog:create-project-directory",
  ]);

  const failure = createHarness({ failProjectOperations: true });
  await failure.invoke("project:create-empty", { name: "Research" });
  await failure.invoke("project:inspect-root", { root: "/project" });
  await failure.invoke("dialog:create-project-directory");
  assert.deepEqual(failure.calls.projectFailures.map(({ operation, authorizedPaths }) => [
    operation,
    authorizedPaths,
  ]), [
    ["project.create", undefined],
    ["project.inspectRoot", ["/project"]],
    ["project.createDirectory", ["/selected"]],
  ]);
});

test("keeps every PPT ingress and release operation behind the host writer gate", async () => {
  const requestLocalBackend = async () => ({ status: 204 });
  const harness = createHarness({ localBackendRequest: requestLocalBackend });
  assert.deepEqual(await harness.invoke("dialog:pick-ppt-pro-files", { kind: "reference" }), [
    "picked",
  ]);
  assert.equal(await harness.invoke("ppt-pro:import-local-file", { filePath: "/deck.pptx" }), "local");
  assert.equal(await harness.invoke("ppt-pro:release-file", { fileId: "file-1" }), "released");
  assert.deepEqual(harness.calls.writers, [
    "dialog:pick-ppt-pro-files",
    "ppt-pro:import-local-file",
      "ppt-pro:release-file",
  ]);
  for (const [, , dependencies] of harness.calls.ppt) {
    assert.equal(dependencies.requestLocalBackend, requestLocalBackend);
    assert.equal(dependencies.createRequestId(), "request-1");
  }
});

test("reads, opens, renames, and deletes only resolved workspace files", async () => {
  const requestLocalBackend = async () => ({ status: 200 });
  const harness = createHarness({ localBackendRequest: requestLocalBackend });
  const request = { relativePath: "docs/note.txt", target: TARGET };

  assert.deepEqual(await harness.invoke("workspace-file:read-bytes", request), {
    status: "ok",
    name: "note.txt",
    mimeType: "text/plain",
    base64: "ZGF0YQ==",
  });
  assert.deepEqual(await harness.invoke("workspace-file:open", request), { status: "opened" });
  assert.deepEqual(await harness.invoke("workspace-file:open-with", request), { status: "opened" });
  assert.deepEqual(await harness.invoke("workspace-file:rename", {
    name: "guide.txt",
    ...request,
  }), { status: "renamed", relativePath: "docs/guide.txt" });
  assert.deepEqual(await harness.invoke("workspace-file:delete", request), { status: "trashed" });
  assert.deepEqual(harness.calls.writers, ["workspace-file:rename", "workspace-file:delete"]);
  assert.deepEqual(harness.calls.trashed, ["/workspace/docs/note.txt"]);
});

test("rejects malformed, oversized, non-file, blocked, and host-failed workspace requests", async () => {
  const invalid = createHarness();
  assert.equal((await invalid.invoke("workspace-file:read-bytes", {
    relativePath: "note.txt",
    target: TARGET,
    root: "/forged",
  })).code, "workspace_file_read_failed");

  const oversized = createHarness({ fileSize: 9 });
  assert.equal((await oversized.invoke("workspace-file:read-bytes", {
    relativePath: "note.txt",
    target: TARGET,
  })).code, "file_too_large");
  assert.deepEqual(oversized.calls.failed[0].authorizedPaths, []);

  const nonFile = createHarness({ nonFile: true });
  assert.equal((await nonFile.invoke("workspace-file:open", {
    relativePath: "folder",
    target: TARGET,
  })).code, "workspace_file_open_failed");

  const blocked = createHarness();
  assert.equal((await blocked.invoke("workspace-file:open", {
    relativePath: "run.EXE",
    target: TARGET,
  })).code, "workspace_file_open_blocked");
  assert.equal((await blocked.invoke("workspace-file:open-with", {
    relativePath: "run.EXE",
    target: TARGET,
  })).code, "workspace_file_open_blocked");

  const hostFailed = createHarness({ openPathError: "no association" });
  assert.equal((await hostFailed.invoke("workspace-file:open", {
    relativePath: "note.txt",
    target: TARGET,
  })).code, "workspace_file_open_failed");
  const chooserFailed = createHarness({ openFileWithSystemDialog: async () => false });
  assert.equal((await chooserFailed.invoke("workspace-file:open-with", {
    relativePath: "note.txt",
    target: TARGET,
  })).code, "workspace_file_open_with_failed");
  assert.deepEqual(chooserFailed.calls.failed[0].authorizedPaths, []);
});


test("workspace authority failure stops every host action before resolving a file", async () => {
  const resolutions = [];
  const harness = createHarness({
    openFileWithSystemDialog: async () => assert.fail("chooser must not run"),
    operations: {
      resolveAuthorizedWorkspaceRoot: async () => { throw new Error("authority denied"); },
      resolveProjectEntry: async (...args) => {
        resolutions.push(args);
        assert.fail("path resolution must follow authority");
      },
      renameProjectEntry: async () => assert.fail("rename must follow authority"),
    },
  });
  for (const [channel, operation, code] of [
    ["open", "open", "open"],
    ["open-with", "openWith", "open_with"],
    ["rename", "rename", "rename"],
    ["delete", "delete", "delete"],
  ]) {
    const request = { relativePath: "note.txt", target: TARGET };
    if (channel === "rename") request.name = "renamed.txt";
    assert.deepEqual(await harness.invoke(`workspace-file:${channel}`, request), {
      status: "failed",
      code: `workspace_file_${code}_failed`,
    });
    const failure = harness.calls.failed.at(-1);
    assert.equal(failure.operation, `workspaceFile.${operation}`);
    assert.equal(failure.error.message, "authority denied");
  }
  assert.deepEqual(resolutions, []);
  assert.deepEqual(harness.calls.trashed, []);
  assert.deepEqual(harness.calls.writers, ["workspace-file:rename", "workspace-file:delete"]);
});
