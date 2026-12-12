import type {
  ArtifactContentResource,
  ArtifactListResource,
  LauncherListResource,
} from "../contracts/artifacts";
import type { LocalApiTransport } from "./local-api-transport";

export interface ArtifactClient {
  listLaunchers(): Promise<LauncherListResource>;
  listArtifacts(): Promise<ArtifactListResource>;
  readArtifactContent(artifactId: string): Promise<ArtifactContentResource>;
}

export function createArtifactClient(
  transport: LocalApiTransport,
): ArtifactClient {
  const { request } = transport;
  return {
    listLaunchers: () => request("/v1/launchers"),
    listArtifacts: () => request("/v1/artifacts"),
    readArtifactContent: (artifactId) =>
      request(`/v1/artifacts/${encodeURIComponent(artifactId)}/content`),
  };
}
