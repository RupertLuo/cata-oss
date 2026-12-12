import { isNativeFailureResult, nativeOperationError } from "./native-failure";

export type ArtifactSaveResult =
  | { status: "saved"; path: string }
  | { status: "cancelled" }
  | { status: "failed"; code: string; message?: string; diagnostic?: { source: "electron" | "native"; rawCode?: string; rawMessage?: string; rawAction?: string } };

export async function downloadArtifact(
  _client: unknown,
  artifact: { id: string; name: string },
  save: (artifactId: string, name: string) => Promise<ArtifactSaveResult> =
    (artifactId, name) => window.catalystDesktop.saveArtifact(artifactId, name),
): Promise<ArtifactSaveResult> {
  const result = await save(artifact.id, artifact.name);
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "artifact_save_failed",
    message: "The artifact could not be saved.",
    action: "Choose a writable destination and retry.",
  });
  return result;
}
