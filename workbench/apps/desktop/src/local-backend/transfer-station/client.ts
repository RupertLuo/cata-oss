import {
  decodeDraftInsert,
  decodeTransferStationSnapshot,
  encodeTransferSource,
  type DraftInsert,
  type TransferSourceRef,
  type TransferStationSnapshot,
} from "./contracts";

interface TransferStationTransport {
  request<T>(path: string, decode: (value: unknown) => T): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "DELETE",
    requestId: string,
    body: unknown,
    decode: (value: unknown) => T,
  ): Promise<T>;
  segment(value: string): string;
  contractError(): Error;
}

export type LibraryAction = "favorite" | "unfavorite" | "removeReadlist";
export interface TransferStationClient {
  /** `title` names the saved item when its file name cannot tell it apart from its siblings. */
  saveLibrary?(source: TransferSourceRef, favorite: boolean, requestId: string, title?: string): Promise<TransferStationSnapshot>;
  changeLibrary?(itemIds: string[], action: LibraryAction, confirmDelete: boolean, requestId: string): Promise<TransferStationSnapshot>;
  list(): Promise<TransferStationSnapshot>;
  add(source: TransferSourceRef, requestId: string): Promise<TransferStationSnapshot>;
  remove(itemId: string, requestId: string): Promise<TransferStationSnapshot>;
  clear(requestId: string): Promise<TransferStationSnapshot>;
  resolve(itemId: string, requestId: string): Promise<DraftInsert>;
  retry(itemId: string, requestId: string): Promise<TransferStationSnapshot>;
}

export function createTransferStationClient(
  transport: TransferStationTransport,
): TransferStationClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch {
      throw transport.contractError();
    }
  };
  const snapshot = decode(decodeTransferStationSnapshot);
  return {
    saveLibrary: (source, favorite, requestId, title) => transport.mutation("/v1/transfer-station/library/save", "POST", requestId, { source: encodeTransferSource(source), favorite, ...(title ? { title } : {}) }, snapshot),
    changeLibrary: (itemIds, action, confirmDelete, requestId) => transport.mutation("/v1/transfer-station/library/change", "POST", requestId, { itemIds, action, confirmDelete }, snapshot),
    list: () => transport.request("/v1/transfer-station", snapshot),
    add: (source, requestId) =>
      transport.mutation(
        "/v1/transfer-station/items",
        "POST",
        requestId,
        encodeTransferSource(source),
        snapshot,
      ),
    remove: (itemId, requestId) =>
      transport.mutation(
        `/v1/transfer-station/items/${transport.segment(itemId)}`,
        "DELETE",
        requestId,
        undefined,
        snapshot,
      ),
    clear: (requestId) =>
      transport.mutation(
        "/v1/transfer-station/items",
        "DELETE",
        requestId,
        undefined,
        snapshot,
      ),
    resolve: (itemId, requestId) =>
      transport.mutation(
        `/v1/transfer-station/items/${transport.segment(itemId)}/resolve`,
        "POST",
        requestId,
        undefined,
        decode(decodeDraftInsert),
      ),
    retry: (itemId, requestId) =>
      transport.mutation(
        `/v1/transfer-station/items/${transport.segment(itemId)}/retry`,
        "POST",
        requestId,
        undefined,
        snapshot,
      ),
  };
}
