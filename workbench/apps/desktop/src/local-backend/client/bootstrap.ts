import type { DesktopLocalBackendBootstrap } from "../contracts/runtime";

/** Internal direct-loopback bootstrap used by Local API transport tests and operators. */
export interface TcpLocalBackendBootstrap {
  apiVersion: "v1";
  address: string;
  serviceInstanceId: string;
  capabilityToken: string;
  transport?: "tcp";
}

export type LocalApiBootstrap =
  | DesktopLocalBackendBootstrap
  | TcpLocalBackendBootstrap;

export function localApiCapabilityToken(bootstrap: LocalApiBootstrap): string {
  return bootstrap.transport === "stdio" ? "" : bootstrap.capabilityToken;
}
