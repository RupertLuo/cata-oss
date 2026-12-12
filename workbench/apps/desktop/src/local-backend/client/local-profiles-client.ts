import {
  decodeLocalProfilesSnapshot,
  type LocalProfilesSnapshot,
} from "../contracts/local-profiles";
import type { LocalApiTransport } from "./local-api-transport";

export interface LocalProfilesClient {
  readLocalProfiles(): Promise<LocalProfilesSnapshot>;
  selectLocalProfile(accountId: string | null): Promise<LocalProfilesSnapshot>;
}

export function createLocalProfilesClient(
  transport: LocalApiTransport,
): LocalProfilesClient {
  const { request } = transport;
  return {
    readLocalProfiles: async () =>
      decodeLocalProfilesSnapshot(await request("/v1/system/local-profiles")),
    selectLocalProfile: async (accountId) =>
      decodeLocalProfilesSnapshot(
        await request("/v1/system/local-profiles/select", {
          method: "POST",
          body: JSON.stringify({ accountId }),
        }),
      ),
  };
}
