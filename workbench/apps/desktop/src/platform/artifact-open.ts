import { isNativeFailureResult, nativeOperationError } from "./native-failure";

export type ArtifactOpenResult =
  | { status: "opened"; path: string }
  | { status: "failed"; code: string; message?: string; diagnostic?: { source: "electron" | "native"; rawCode?: string; rawMessage?: string; rawAction?: string } };

async function runArtifactOperation<T>(
  operation: Promise<T>,
  fallback: { code: string; message: string; action: string },
): Promise<Exclude<T, { status: "failed" }>> {
  const result = await operation;
  if (isNativeFailureResult(result)) throw nativeOperationError(result, fallback);
  return result as Exclude<T, { status: "failed" }>;
}

export async function openArtifactPath(
  path: string,
): Promise<{ status: "opened"; path: string }> {
  return runArtifactOperation(window.catalystDesktop.openArtifact(path), {
    code: "artifact_open_failed", message: "The artifact could not be opened.", action: "Check the file and retry opening it.",
  });
}

export async function openArtifactWith(
  path: string,
): Promise<{ status: "shown" }> {
  return runArtifactOperation(window.catalystDesktop.openFileWith(path), {
    code: "file_open_with_failed", message: "The Open With dialog could not be shown.", action: "Check the file and retry.",
  });
}

export async function copyArtifactPath(
  path: string,
): Promise<{ status: "copied" }> {
  return runArtifactOperation(window.catalystDesktop.copyFilePath(path), {
    code: "file_copy_path_failed", message: "The file path could not be copied.", action: "Retry copying the path.",
  });
}

export async function copyArtifactContent(
  path: string,
): Promise<{ status: "copied"; mode: "text" | "image" | "file" }> {
  return runArtifactOperation(window.catalystDesktop.copyFileContent(path), {
    code: "file_copy_content_failed", message: "The file content could not be copied.", action: "Check the file and retry.",
  });
}

export async function revealArtifact(
  path: string,
): Promise<{ status: "shown" }> {
  return runArtifactOperation(window.catalystDesktop.revealTurnAttachment(path), {
    code: "attachment_reveal_failed", message: "The file could not be revealed.", action: "Check the file and retry.",
  });
}

export async function openArtifact(
  artifact: { materializedPath: string },
  open: (materializedPath: string) => Promise<ArtifactOpenResult> =
    openArtifactPath,
): Promise<ArtifactOpenResult> {
  const result = await open(artifact.materializedPath);
  if (isNativeFailureResult(result)) {
    throw nativeOperationError(result, {
      code: "artifact_open_failed",
      message: "The artifact could not be opened.",
      action: "Check the file and retry opening it.",
    });
  }
  return result;
}
