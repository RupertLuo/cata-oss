import type { ProjectResource } from "../local-backend/contracts";
import { isNativeFailureResult, nativeOperationError } from "./native-failure";

export async function showProjectInFolder(project: ProjectResource): Promise<{ status: "shown" }> {
  const result = await window.catalystDesktop.showProjectInFolder(project.root);
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "project_show_failed",
    message: "The project folder could not be shown.",
    action: "Check the project folder and retry.",
  });
  return result;
}
