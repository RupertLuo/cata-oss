import { describe, expect, it } from "vitest";

import {
  createTransferStationDisplayWindow,
  moveTransferStationDisplayWindow,
  reconcileTransferStationDisplayWindow,
  selectTransferStationDisplayItems,
  TRANSFER_STATION_PAGE_SIZE,
} from "./display-window";

describe("transfer station display window", () => {
  it("moves both directions while retaining three lightweight page indexes", () => {
    const items = itemIds(1_000);
    let window = createTransferStationDisplayWindow(items);

    expect(selectTransferStationDisplayItems(window, items)).toHaveLength(
      TRANSFER_STATION_PAGE_SIZE,
    );
    for (let step = 0; step < 4; step += 1) {
      window = moveTransferStationDisplayWindow(window, items, 1);
    }

    expect(window).toMatchObject({
      anchorId: "item-200",
      firstPage: 2,
      lastPage: 4,
    });
    expect(selectTransferStationDisplayItems(window, items)).toHaveLength(
      TRANSFER_STATION_PAGE_SIZE,
    );
    expect(selectTransferStationDisplayItems(window, items)[0]).toEqual({ id: "item-200" });

    for (let step = 0; step < 4; step += 1) {
      window = moveTransferStationDisplayWindow(window, items, -1);
    }
    expect(window).toMatchObject({
      anchorId: "item-0",
      firstPage: 0,
      lastPage: 2,
    });
    expect(selectTransferStationDisplayItems(window, items)[0]).toEqual({ id: "item-0" });
  });

  it("follows a stable item ID across snapshot reorder", () => {
    const items = itemIds(500);
    let window = createTransferStationDisplayWindow(items);
    for (let step = 0; step < 6; step += 1) {
      window = moveTransferStationDisplayWindow(window, items, 1);
    }
    expect(window.anchorId).toBe("item-300");

    const reordered = [
      ...items.slice(0, 150),
      items[300],
      ...items.slice(150, 300),
      ...items.slice(301),
    ];
    const reconciled = reconcileTransferStationDisplayWindow(window, reordered);

    expect(reconciled.anchorId).toBe("item-300");
    expect(reconciled.anchorIndex).toBe(150);
    expect(reconciled.firstPage).toBe(1);
    expect(reconciled.lastPage).toBe(3);
  });

  it("keeps the deleted anchor's absolute position instead of jumping to page one", () => {
    const items = itemIds(500);
    let window = createTransferStationDisplayWindow(items);
    for (let step = 0; step < 6; step += 1) {
      window = moveTransferStationDisplayWindow(window, items, 1);
    }

    const withoutAnchor = items.filter((item) => item.id !== window.anchorId);
    const reconciled = reconcileTransferStationDisplayWindow(window, withoutAnchor);

    expect(reconciled.anchorId).toBe("item-301");
    expect(reconciled.anchorIndex).toBe(300);
    expect(reconciled.firstPage).toBe(4);
    expect(reconciled.lastPage).toBe(6);
  });
});

function itemIds(count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: `item-${index}` }));
}
