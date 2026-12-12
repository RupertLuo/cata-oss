// Boundary: legacy raw-root project-file bridge. New file surfaces use workspace-files.ts.

import { isNativeFailureResult, nativeOperationError } from "./native-failure";

async function runProjectFileOperation<T>(operation: Promise<T>): Promise<Exclude<T, { status: "failed" }>> {
  const result = await operation;
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "project_file_operation_failed",
    message: "The project file operation failed.",
    action: "Check the file and retry.",
  });
  return result as Exclude<T, { status: "failed" }>;
}

export async function openProjectFile(
  root: string,
  relativePath: string,
): Promise<{ status: "opened" }> {
  return runProjectFileOperation(window.catalystDesktop.openProjectFile(root, relativePath));
}

export async function openProjectFileWith(
  root: string,
  relativePath: string,
): Promise<{ status: "opened" } | { status: "cancelled" }> {
  return runProjectFileOperation(window.catalystDesktop.openProjectFileWith(root, relativePath));
}

export async function renameProjectFile(
  root: string,
  relativePath: string,
  name: string,
): Promise<{ status: "renamed"; relativePath: string }> {
  return runProjectFileOperation(window.catalystDesktop.renameProjectFile(root, relativePath, name));
}

export async function deleteProjectFile(
  root: string,
  relativePath: string,
): Promise<{ status: "trashed" }> {
  return runProjectFileOperation(window.catalystDesktop.deleteProjectFile(root, relativePath));
}
