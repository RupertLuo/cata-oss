import type { TransferStationItem } from "../../local-backend/transfer-station";
import type { AppFailure } from "../../local-backend/app-failure";

export interface TransferStationState {
  items: TransferStationItem[];
  loadStatus: "idle" | "loading" | "ready" | "error";
  loadFailure: AppFailure | null;
  addFailure: AppFailure | null;
  clearFailure: AppFailure | null;
  removeFailures: Record<string, AppFailure>;
  retryFailures: Record<string, AppFailure>;
  resolveFailures: Record<string, AppFailure>;
}

export function initialTransferStationState(): TransferStationState {
  return {
    items: [],
    loadStatus: "idle",
    loadFailure: null,
    addFailure: null,
    clearFailure: null,
    removeFailures: {},
    retryFailures: {},
    resolveFailures: {},
  };
}
