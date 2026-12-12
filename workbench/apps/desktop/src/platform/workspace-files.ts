// Boundary: typed renderer access to Local Backend-authorized workspace file operations.

import type { FileRootDescriptor } from "../local-backend/contracts";
import { isNativeFailureResult, nativeOperationError } from "./native-failure";

type Successful<T> = Exclude<Awaited<T>, { status: "failed" }>;

async function runWorkspaceFileOperation<T>(operation: Promise<T>): Promise<Successful<T>> {
  const result = await operation;
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "workspace_file_operation_failed",
    message: "The workspace file operation failed.",
    action: "Check the file and retry.",
  });
  return result as Successful<T>;
}

export interface WorkspaceFileActions {
  readBytes(
    root: FileRootDescriptor,
    relativePath: string,
  ): Promise<Successful<ReturnType<Window["catalystDesktop"]["readWorkspaceFileBytes"]>>>;
  open(
    root: FileRootDescriptor,
    relativePath: string,
  ): Promise<{ status: "opened" }>;
  openWithDefault(
    root: FileRootDescriptor,
    relativePath: string,
  ): Promise<{ status: "opened" } | { status: "cancelled" }>;
  rename(
    root: FileRootDescriptor,
    relativePath: string,
    name: string,
  ): Promise<{ status: "renamed"; relativePath: string }>;
  delete(
    root: FileRootDescriptor,
    relativePath: string,
  ): Promise<{ status: "trashed" }>;
}

export const workspaceFileActions: WorkspaceFileActions = {
  readBytes: (root, relativePath) =>
    runWorkspaceFileOperation(window.catalystDesktop.readWorkspaceFileBytes(root.target, relativePath)),
  open: (root, relativePath) =>
    runWorkspaceFileOperation(window.catalystDesktop.openWorkspaceFile(root.target, relativePath)),
  openWithDefault: (root, relativePath) =>
    runWorkspaceFileOperation(window.catalystDesktop.openWorkspaceFileWith(root.target, relativePath)),
  rename: (root, relativePath, name) =>
    runWorkspaceFileOperation(window.catalystDesktop.renameWorkspaceFile(root.target, relativePath, name)),
  delete: (root, relativePath) =>
    runWorkspaceFileOperation(window.catalystDesktop.deleteWorkspaceFile(root.target, relativePath)),
};

export function onOfficeFileSaved(listener: Parameters<Window["catalystDesktop"]["onCataOfficeFileSaved"]>[0]) {
  return window.catalystDesktop?.onCataOfficeFileSaved?.(listener);
}
