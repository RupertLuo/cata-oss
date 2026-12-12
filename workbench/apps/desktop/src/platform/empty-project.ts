import { isNativeFailureResult, nativeOperationError } from "./native-failure";

export type EmptyProjectResult =
  | { status: "created"; name: string; root: string }
  | { status: "failed"; code: string; message?: string; diagnostic?: { source: "electron" | "native"; rawCode?: string; rawMessage?: string; rawAction?: string } };

export async function createEmptyProject(name: string): Promise<Extract<EmptyProjectResult, { status: "created" }>> {
  const result = await window.catalystDesktop.createEmptyProject(name);
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "empty_project_create_failed",
    message: "The empty project could not be created.",
    action: "Check the project name and Downloads folder, then retry.",
  });
  return result;
}
