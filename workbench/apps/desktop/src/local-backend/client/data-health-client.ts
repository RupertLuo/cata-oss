import type { DataHealthResource } from "../contracts/data-health";
import { decodeDataHealthResource } from "../contracts/data-health";
import type { LocalApiTransport } from "./local-api-transport";

export interface DataHealthClient {
  readDataHealth(): Promise<DataHealthResource>;
}

export function createDataHealthClient(
  transport: LocalApiTransport,
): DataHealthClient {
  const { request } = transport;
  return {
    readDataHealth: async () =>
      decodeDataHealthResource(await request("/v1/system/data-health")),
  };
}
