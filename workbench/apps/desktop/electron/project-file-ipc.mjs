import { createNativeFileActions } from "./native-file-actions.mjs";
import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

export function registerProjectFileIpc({
  ipcMain,
  blockedOpenExtensions,
  nativeFailed,
  nativeFailure,
  openFileWithSystemDialog,
  readPreview,
  renameProjectEntry,
  resolveProjectEntry,
  resolveProjectFile,
  runHostFileWriter,
  shell,
  recordTelemetry,
}) {
  const fileHost = createNativeFileActions({
    blockedOpenExtensions,
    nativeFailed,
    openFileWithSystemDialog,
    shell,
    scope: "project",
  });

  ipcMain.handle("project-file:preview", async (_event, request) => {
    try {
      const result = await readPreview(await resolveProjectFile(request?.root, request?.relativePath));
      emitTelemetry(recordTelemetry, { eventId: `preview:${opaqueTelemetryId(request?.relativePath)}`, module: "preview", action: "load_completed", success: true });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `preview:${opaqueTelemetryId(request?.relativePath)}`, module: "preview", action: "load_failed", success: false, errorCode: "project_file_preview_failed" });
      return {
        kind: "failed",
        ...nativeFailure("projectFile.preview", "project_file_preview_failed", error),
      };
    }
  });

  ipcMain.handle("project-file:open", async (_event, request) => {
    try {
      const filePath = await resolveProjectFile(request?.root, request?.relativePath);
      const result = await fileHost.open(filePath);
      emitTelemetry(recordTelemetry, { eventId: `project-open:${opaqueTelemetryId(request?.relativePath)}`, module: "workspace_files", action: "file_opened", success: result?.status === "opened" });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `project-open:${opaqueTelemetryId(request?.relativePath)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "project_file_open_failed" });
      return nativeFailed("projectFile.open", "project_file_open_failed", error);
    }
  });

  ipcMain.handle("project-file:open-with", async (_event, request) => {
    try {
      const filePath = await resolveProjectFile(request?.root, request?.relativePath);
      const result = await fileHost.openWith(filePath);
      emitTelemetry(recordTelemetry, { eventId: `project-open-with:${opaqueTelemetryId(request?.relativePath)}`, module: "workspace_files", action: "file_opened", success: result?.status === "opened" });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `project-open-with:${opaqueTelemetryId(request?.relativePath)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "project_file_open_with_failed" });
      return nativeFailed("projectFile.openWith", "project_file_open_with_failed", error);
    }
  });

  ipcMain.handle("project-file:rename", (_event, request) => runHostFileWriter(
    "project-file:rename",
    async () => {
      try {
        const entry = await renameProjectEntry(request?.root, request?.relativePath, request?.name);
        return { status: "renamed", relativePath: entry.relativePath };
      } catch (error) {
        return nativeFailed("projectFile.rename", "project_file_rename_failed", error);
      }
    },
  ));

  ipcMain.handle("project-file:delete", (_event, request) => runHostFileWriter(
    "project-file:delete",
    async () => {
      try {
        const entry = await resolveProjectEntry(request?.root, request?.relativePath);
        return await fileHost.trash(entry.path);
      } catch (error) {
        return nativeFailed("projectFile.delete", "project_file_delete_failed", error);
      }
    },
  ));
}
