import type {
  DraftInsert,
  TransferSourceRef,
  TransferStationItem,
} from "../../local-backend/transfer-station";
import type { TransferStationState } from "../../state/transfer-station/state";

export interface TransferStationBinding {
  authorityKey?: string;
  state: {
    items: TransferStationItem[];
    loadStatus: TransferStationState["loadStatus"];
    loadFailure: TransferStationState["loadFailure"];
    addFailure: TransferStationState["addFailure"];
    clearFailure: TransferStationState["clearFailure"];
    removeFailures: TransferStationState["removeFailures"];
    retryFailures: TransferStationState["retryFailures"];
    resolveFailures: TransferStationState["resolveFailures"];
  };
  actions: {
    saveLibrary?(source: TransferSourceRef, favorite: boolean, title?: string): Promise<void>;
    changeLibrary?(itemIds: string[], action: "favorite" | "unfavorite" | "removeReadlist", confirmDelete?: boolean): Promise<void>;
    add(source: TransferSourceRef): Promise<void>;
    remove(itemId: string): Promise<void>;
    clear(): Promise<void>;
    retry(itemId: string): Promise<void>;
    resolve(itemId: string): Promise<DraftInsert>;
    dismissFailure(
      lane: "load" | "add" | "clear" | "remove" | "retry" | "resolve",
      itemId?: string,
    ): void;
  };
}

export interface TransferStationProps {
  binding: TransferStationBinding;
  composerErrors?: Readonly<Record<string, string>>;
  onDismissComposerError?: (itemId: string) => void;
}
