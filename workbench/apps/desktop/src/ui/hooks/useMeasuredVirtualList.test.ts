import { describe, expect, it } from "vitest";

import { computeVirtualListWindow } from "./useMeasuredVirtualList";

describe("computeVirtualListWindow", () => {
  it("returns an empty window for an empty list", () => {
    expect(computeVirtualListWindow({
      heights: [],
      overscan: 2,
      scrollTop: 0,
      viewportHeight: 400,
    })).toEqual({
      start: 0,
      end: 0,
      visibleStart: 0,
      visibleEnd: 0,
      before: 0,
      after: 0,
      total: 0,
    });
  });

  it("selects the viewport with item-count overscan", () => {
    expect(computeVirtualListWindow({
      heights: [100, 200, 300, 400, 500],
      overscan: 1,
      scrollTop: 300,
      viewportHeight: 300,
    })).toEqual({
      start: 1,
      end: 4,
      visibleStart: 2,
      visibleEnd: 3,
      before: 100,
      after: 500,
      total: 1_500,
    });
  });

  it("clamps an overscrolled viewport to the final item", () => {
    expect(computeVirtualListWindow({
      heights: [80, 120],
      overscan: 0,
      scrollTop: 500,
      viewportHeight: 100,
    })).toEqual({
      start: 1,
      end: 2,
      visibleStart: 1,
      visibleEnd: 2,
      before: 80,
      after: 0,
      total: 200,
    });
  });
});
