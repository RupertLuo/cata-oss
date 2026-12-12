// Boundary: Electron project/workspace host capabilities and their capability-limited IPC.

import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { createEmptyProject } from "./empty-project.mjs";
import { createPptProFileImportHandlers } from "./ppt-pro-file-import.mjs";
import { createProjectDirectory } from "./project-directory.mjs";
import { renameProjectEntry, resolveProjectEntry } from "./project-file-operations.mjs";
import { createNativeFileActions } from "./native-file-actions.mjs";
import { registerProjectFileIpc } from "./project-file-ipc.mjs";
import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";
import { inspectProjectRoot } from "./project-root.mjs";
import { resolveAuthorizedWorkspaceRoot } from "./workspace-file-authority.mjs";

function exactWorkspaceFileRequest(value, includeName = false) {
  const expectedKeys = includeName
    ? "name,relativePath,target"
    : "relativePath,target";
  const keys = value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).sort().join(",")
    : "";
  if (
    keys !== expectedKeys
    || typeof value.relativePath !== "string"
    || value.relativePath.length === 0
    || (includeName && (typeof value.name !== "string" || value.name.length === 0))
  ) {
    throw new Error("invalid workspace file request");
  }
  return value;
}

export function registerProjectWorkspaceIpc({
  blockedOpenExtensions,
  downloadsPath,
  fileSystem = {},
  ipcMain,
  localBackendRequest,
  maxFilePreviewBytes,
  mimeTypeFor,
  nativeFailed,
  nativeFailure,
  openFileWithSystemDialog,
  readPreview,
  reportProjectFailure,
  runHostFileWriter,
  shell,
  showOpenDialog,
  showSaveDialog,
  tempRoot,
  operations = {},
  recordTelemetry,
}) {
  const fileHost = createNativeFileActions({
    blockedOpenExtensions,
    nativeFailed,
    openFileWithSystemDialog,
    shell,
    scope: "workspace",
  });

  const canonicalize = fileSystem.realpath ?? realpath;
  const readFileBytes = fileSystem.readFile ?? readFile;
  const statFile = fileSystem.lstat ?? lstat;
  const createEmpty = operations.createEmptyProject ?? createEmptyProject;
  const createDirectory = operations.createProjectDirectory ?? createProjectDirectory;
  const createPptImport = operations.createPptProFileImportHandlers
    ?? createPptProFileImportHandlers;
  const inspectRoot = operations.inspectProjectRoot ?? inspectProjectRoot;
  const registerProjectFiles = operations.registerProjectFileIpc ?? registerProjectFileIpc;
  const renameEntry = operations.renameProjectEntry ?? renameProjectEntry;
  const resolveEntry = operations.resolveProjectEntry ?? resolveProjectEntry;
  const resolveWorkspaceRoot = operations.resolveAuthorizedWorkspaceRoot
    ?? resolveAuthorizedWorkspaceRoot;

  async function resolveProjectFile(rootValue, relativeValue) {
    const entry = await resolveEntry(rootValue, relativeValue);
    if (entry.kind !== "file") throw new Error("not a regular file");
    return entry.path;
  }

  const pptProFileImport = createPptImport({
    canonicalize,
    createRequestId: operations.createRequestId ?? randomUUID,
    requestLocalBackend: localBackendRequest,
    showOpenDialog,
    statFile,
    tempRoot,
  });

  ipcMain.handle("dialog:pick-directory", async () => {
    try {
      const result = await showOpenDialog({ properties: ["openDirectory"] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    } catch (error) {
      return nativeFailed("dialog.pickDirectory", "directory_pick_failed", error);
    }
  });
  ipcMain.handle("project:create-empty", (_event, request) =>
    runHostFileWriter("project:create-empty", () => createEmpty(
      downloadsPath,
      request?.name,
      {
        reportFailure: (code, message, error) => reportProjectFailure(
          "project.create",
          code,
          message,
          error,
        ),
      },
    )));
  ipcMain.handle("project:inspect-root", (_event, request) =>
    inspectRoot(request?.root, {
      reportFailure: (code, message, error, authorizedPaths) => reportProjectFailure(
        "project.inspectRoot",
        code,
        message,
        error,
        authorizedPaths,
      ),
    }));
  ipcMain.handle("dialog:create-project-directory", () => runHostFileWriter(
    "dialog:create-project-directory",
    () => createDirectory({
      reportFailure: (code, message, error, authorizedPaths) => reportProjectFailure(
        "project.createDirectory",
        code,
        message,
        error,
        authorizedPaths,
      ),
      showSaveDialog,
    }),
  ));
  ipcMain.handle("dialog:pick-ppt-pro-files", (_event, request) => runHostFileWriter(
    "dialog:pick-ppt-pro-files",
    () => pptProFileImport.pickFiles(request),
  ));
  ipcMain.handle("ppt-pro:import-local-file", (_event, request) => runHostFileWriter(
    "ppt-pro:import-local-file",
    () => pptProFileImport.importLocalFile(request),
  ));
  ipcMain.handle("ppt-pro:release-file", (_event, request) => runHostFileWriter(
    "ppt-pro:release-file",
    () => pptProFileImport.releaseFile(request),
  ));
  ipcMain.handle("project:show-in-folder", async (_event, request) => {
    try {
      const requestedRoot = String(request?.root || "");
      if (!path.isAbsolute(requestedRoot)) throw new Error("project root must be absolute");
      const metadata = await statFile(requestedRoot);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("project root must be a real directory");
      }
      shell.showItemInFolder(await canonicalize(requestedRoot));
      return { status: "shown" };
    } catch (error) {
      return nativeFailed(
        "project.showInFolder",
        "project_show_in_folder_failed",
        error,
        [String(request?.root || "")],
      );
    }
  });

  registerProjectFiles({
    ipcMain,
    blockedOpenExtensions,
    nativeFailed,
    nativeFailure,
    openFileWithSystemDialog,
    readPreview,
    renameProjectEntry: renameEntry,
    resolveProjectEntry: resolveEntry,
    resolveProjectFile,
    runHostFileWriter,
    shell,
    recordTelemetry,
  });

  ipcMain.handle("workspace-file:read-bytes", async (_event, value) => {
    try {
      const request = exactWorkspaceFileRequest(value);
      const root = await resolveWorkspaceRoot(request.target, localBackendRequest);
      const filePath = await resolveProjectFile(root, request.relativePath);
      const metadata = await statFile(filePath);
      if (metadata.size > maxFilePreviewBytes) {
        return nativeFailed(
          "workspaceFile.read",
          "file_too_large",
          new Error("The workspace file exceeds the preview size limit."),
          [],
        );
      }
      const bytes = await readFileBytes(filePath);
      const result = {
        status: "ok",
        name: path.basename(filePath),
        mimeType: mimeTypeFor(filePath),
        base64: bytes.toString("base64"),
      };
      emitTelemetry(recordTelemetry, { eventId: `workspace-read:${opaqueTelemetryId(request.relativePath)}`, module: "workspace_files", action: "load_completed", success: true });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `workspace-read:${opaqueTelemetryId(value?.relativePath)}`, module: "workspace_files", action: "load_failed", success: false, errorCode: "workspace_file_read_failed" });
      return nativeFailed("workspaceFile.read", "workspace_file_read_failed", error);
    }
  });
  ipcMain.handle("workspace-file:open", async (_event, value) => {
    try {
      const request = exactWorkspaceFileRequest(value);
      const root = await resolveWorkspaceRoot(request.target, localBackendRequest);
      const filePath = await resolveProjectFile(root, request.relativePath);
      const result = await fileHost.open(filePath);
      emitTelemetry(recordTelemetry, { eventId: `workspace-open:${opaqueTelemetryId(request.relativePath)}`, module: "workspace_files", action: "file_opened", success: result?.status === "opened" });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `workspace-open:${opaqueTelemetryId(value?.relativePath)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "workspace_file_open_failed" });
      return nativeFailed("workspaceFile.open", "workspace_file_open_failed", error);
    }
  });
  ipcMain.handle("workspace-file:open-with", async (_event, value) => {
    try {
      const request = exactWorkspaceFileRequest(value);
      const root = await resolveWorkspaceRoot(request.target, localBackendRequest);
      const filePath = await resolveProjectFile(root, request.relativePath);
      const result = await fileHost.openWith(filePath);
      emitTelemetry(recordTelemetry, { eventId: `workspace-open-with:${opaqueTelemetryId(request.relativePath)}`, module: "workspace_files", action: "file_opened", success: result?.status === "opened" });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `workspace-open-with:${opaqueTelemetryId(value?.relativePath)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "workspace_file_open_with_failed" });
      return nativeFailed("workspaceFile.openWith", "workspace_file_open_with_failed", error);
    }
  });
  ipcMain.handle("workspace-file:rename", (_event, value) => runHostFileWriter(
    "workspace-file:rename",
    async () => {
      try {
        const request = exactWorkspaceFileRequest(value, true);
        const root = await resolveWorkspaceRoot(request.target, localBackendRequest);
        const entry = await renameEntry(root, request.relativePath, request.name);
        return { status: "renamed", relativePath: entry.relativePath };
      } catch (error) {
        return nativeFailed("workspaceFile.rename", "workspace_file_rename_failed", error);
      }
    },
  ));
  ipcMain.handle("workspace-file:delete", (_event, value) => runHostFileWriter(
    "workspace-file:delete",
    async () => {
      try {
        const request = exactWorkspaceFileRequest(value);
        const root = await resolveWorkspaceRoot(request.target, localBackendRequest);
        const entry = await resolveEntry(root, request.relativePath);
        return await fileHost.trash(entry.path);
      } catch (error) {
        return nativeFailed("workspaceFile.delete", "workspace_file_delete_failed", error);
      }
    },
  ));
  return {
    importPptProStagedFile: pptProFileImport.importStagedFile,
    validatePptProImport: pptProFileImport.validateImport,
  };
}
