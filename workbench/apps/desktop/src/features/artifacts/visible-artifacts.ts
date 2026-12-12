import type { ArtifactResource } from "../../local-backend/contracts";

export function visibleArtifacts(artifacts: ArtifactResource[]): ArtifactResource[] {
  return artifacts.filter((artifact) => artifact.completionStatus !== "incomplete");
}
