// Boundary: Electron desktop-host directory creation only; never registers projects or interprets product context.

import path from "node:path";
import { mkdir, realpath } from "node:fs/promises";

export async function createProjectDirectory({
  canonicalize = realpath,
  makeDirectory = mkdir,
  reportFailure,
  showSaveDialog,
}) {
  let result;
  try {
    result = await showSaveDialog({
      title: "新建本地项目文件夹",
      buttonLabel: "创建文件夹",
      nameFieldLabel: "文件夹名称",
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
  } catch (error) {
    return {
      status: "failed",
      ...(reportFailure?.(
        "project_directory_dialog_failed",
        "The project directory chooser could not be opened.",
        error,
      ) ?? { code: "project_directory_dialog_failed" }),
    };
  }
  if (result.canceled || !result.filePath) return { status: "cancelled" };
  if (!path.isAbsolute(result.filePath)) {
    return {
      status: "failed",
      ...(reportFailure?.(
        "project_directory_path_invalid",
        "The selected project directory path is invalid.",
        new Error("Project directory path must be absolute."),
      ) ?? { code: "project_directory_path_invalid" }),
    };
  }
  try {
    await makeDirectory(result.filePath, { recursive: false });
    const root = await canonicalize(result.filePath);
    return { status: "created", root };
  } catch (error) {
    const code = error?.code === "EEXIST"
      ? "project_directory_exists"
      : "project_directory_create_failed";
    return {
      status: "failed",
      ...(reportFailure?.(
        code,
        code === "project_directory_exists"
          ? "The selected project directory already exists."
          : "The project directory could not be created.",
        error,
        [result.filePath],
      ) ?? { code }),
    };
  }
}
