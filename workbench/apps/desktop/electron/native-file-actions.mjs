// Boundary: host actions on paths already resolved by the project/workspace IPC owner.

import path from "node:path";

export function createNativeFileActions({
  blockedOpenExtensions,
  nativeFailed,
  openFileWithSystemDialog,
  shell,
  scope,
}) {
  const workspace = scope === "workspace";
  const operationPrefix = workspace ? "workspaceFile" : "projectFile";
  const codePrefix = workspace ? "workspace_file" : "project_file";

  function blocked(filePath, operation) {
    if (!blockedOpenExtensions.has(path.extname(filePath).toLowerCase()))
      return null;
    return nativeFailed(
      `${operationPrefix}.${operation}`,
      `${codePrefix}_open_blocked`,
      new Error(`The ${scope} file extension is blocked.`),
    );
  }

  return {
    async open(filePath) {
      const failure = blocked(filePath, "open");
      if (failure) return failure;
      const error = await shell.openPath(filePath);
      return error
        ? nativeFailed(
            `${operationPrefix}.open`,
            `${codePrefix}_open_failed`,
            new Error(error),
          )
        : { status: "opened" };
    },
    async openWith(filePath) {
      const failure = blocked(filePath, "openWith");
      if (failure) return failure;
      const shown = await openFileWithSystemDialog(filePath);
      return shown
        ? { status: "opened" }
        : nativeFailed(
            `${operationPrefix}.openWith`,
            `${codePrefix}_open_with_failed`,
            new Error("The system application chooser was not shown."),
            [],
          );
    },
    async trash(filePath) {
      await shell.trashItem(filePath);
      return { status: "trashed" };
    },
  };
}
