import type { LocalApiClient } from "../../local-backend/local-api-client";
import type { WorkbenchStore } from "../workbench-store";
import type { MutationCoordinator } from "./mutation-coordinator";

export type RequestIdFactory = (prefix: string) => string;

export interface CommandContext {
  client: LocalApiClient;
  mutations: MutationCoordinator;
  requestId: RequestIdFactory;
  store: WorkbenchStore;
}
