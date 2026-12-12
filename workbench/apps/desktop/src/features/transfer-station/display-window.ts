export const TRANSFER_STATION_PAGE_SIZE = 50;
export const TRANSFER_STATION_RETAINED_PAGES = 3;

export interface TransferStationDisplayWindow {
  anchorId: string | null;
  anchorIndex: number;
  firstPage: number;
  lastPage: number;
}

interface IdentifiedItem {
  id: string;
}

export function createTransferStationDisplayWindow(
  items: readonly IdentifiedItem[],
): TransferStationDisplayWindow {
  return items.length === 0
    ? { anchorId: null, anchorIndex: 0, firstPage: 0, lastPage: 0 }
    : { anchorId: items[0].id, anchorIndex: 0, firstPage: 0, lastPage: 0 };
}

export function reconcileTransferStationDisplayWindow(
  window: TransferStationDisplayWindow,
  items: readonly IdentifiedItem[],
): TransferStationDisplayWindow {
  if (items.length === 0) return createTransferStationDisplayWindow(items);

  const matchedIndex = window.anchorId === null
    ? -1
    : items.findIndex((item) => item.id === window.anchorId);
  const anchorIndex = matchedIndex >= 0
    ? matchedIndex
    : Math.min(window.anchorIndex, items.length - 1);
  const previousPage = Math.floor(window.anchorIndex / TRANSFER_STATION_PAGE_SIZE);
  const anchorPage = Math.floor(anchorIndex / TRANSFER_STATION_PAGE_SIZE);
  const pageDelta = anchorPage - previousPage;
  const pageCount = transferStationPageCount(items.length);
  const retainedPageCount = Math.min(
    TRANSFER_STATION_RETAINED_PAGES,
    window.lastPage - window.firstPage + 1,
    pageCount,
  );
  const firstPage = clampRetainedStart(
    window.firstPage + pageDelta,
    retainedPageCount,
    pageCount,
  );

  return {
    anchorId: items[anchorIndex].id,
    anchorIndex,
    firstPage,
    lastPage: firstPage + retainedPageCount - 1,
  };
}

export function moveTransferStationDisplayWindow(
  window: TransferStationDisplayWindow,
  items: readonly IdentifiedItem[],
  direction: -1 | 1,
): TransferStationDisplayWindow {
  const current = reconcileTransferStationDisplayWindow(window, items);
  if (items.length === 0) return current;

  const pageCount = transferStationPageCount(items.length);
  const currentPage = Math.floor(current.anchorIndex / TRANSFER_STATION_PAGE_SIZE);
  const targetPage = Math.max(0, Math.min(pageCount - 1, currentPage + direction));
  if (targetPage === currentPage) return current;

  let firstPage = Math.min(current.firstPage, targetPage);
  let lastPage = Math.max(current.lastPage, targetPage);
  if (lastPage - firstPage + 1 > TRANSFER_STATION_RETAINED_PAGES) {
    if (direction > 0) firstPage = lastPage - TRANSFER_STATION_RETAINED_PAGES + 1;
    else lastPage = firstPage + TRANSFER_STATION_RETAINED_PAGES - 1;
  }
  const anchorIndex = targetPage * TRANSFER_STATION_PAGE_SIZE;

  return {
    anchorId: items[anchorIndex].id,
    anchorIndex,
    firstPage,
    lastPage,
  };
}

export function selectTransferStationDisplayItems<T>(
  window: TransferStationDisplayWindow,
  items: readonly T[],
): readonly T[] {
  const currentPage = Math.floor(window.anchorIndex / TRANSFER_STATION_PAGE_SIZE);
  const start = currentPage * TRANSFER_STATION_PAGE_SIZE;
  const end = start + TRANSFER_STATION_PAGE_SIZE;
  return items.slice(start, end);
}

export function transferStationPageCount(itemCount: number): number {
  return Math.max(1, Math.ceil(itemCount / TRANSFER_STATION_PAGE_SIZE));
}

function clampRetainedStart(start: number, retainedPageCount: number, pageCount: number): number {
  return Math.max(0, Math.min(start, pageCount - retainedPageCount));
}
