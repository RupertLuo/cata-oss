// Keep Context identity outside the component module so Fast Refresh cannot detach consumers.
import { createContext, useContext, type MouseEvent, type ReactNode } from "react";
import type { HomeFeedResource } from "../../local-backend/selected-channel/home/feed";
import type { DraftInsert, TransferSourceRef } from "../../local-backend/transfer-station";
import type { TransferStationBinding } from "../transfer-station";

export interface LibraryContextValue {
  binding: TransferStationBinding;
  collections: NonNullable<HomeFeedResource["savedCollections"]>;
  /** "pending" only until the first feed snapshot answers it, whoever brought that snapshot in. */
  collectionsStatus: "pending" | "ready" | "error";
  ensureCollections(): void;
  receiveFeed(feed: HomeFeedResource): void;
  resolveCollection(id: string): Promise<DraftInsert>;
  removeCollection(id: string): Promise<void>;
  renderFilePreview(path: string, title: string): ReactNode;
  openSourceMenu(
    event: MouseEvent,
    source: TransferSourceRef,
    onOpen?: () => void,
  ): void;
  saveSource(
    source: TransferSourceRef,
    favorite: boolean,
    title?: string,
  ): Promise<boolean>;
  selectedIds: string[];
  setSelectedIds(ids: string[]): void;
  pendingIds: string[];
  setPendingIds(ids: string[]): void;
  registerComposer(toggle: ((id: string) => void) | null): void;
  toggleReference(id: string): void;
}
export const LibraryContext = createContext<LibraryContextValue | null>(null);
export const useLibrary = () => useContext(LibraryContext);
