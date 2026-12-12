import { describe, expect, it } from "vitest";

import {
  computeVariableListWindow,
  variableListMeasurementScrollAdjustment,
} from "./variable-list-virtualizer";

describe("computeVariableListWindow", () => {
  it("returns an empty window for an empty list", () => {
    expect(computeVariableListWindow({
      heights: [], overscan: 2, scrollTop: 0, viewportHeight: 800,
    })).toEqual({
      start: 0, end: 0, visibleStart: 0, visibleEnd: 0, top: 0, bottom: 0, total: 0,
    });
  });

  it("selects visible variable-height items and represents omissions as spacers", () => {
    expect(computeVariableListWindow({
      heights: [100, 200, 300, 400, 500],
      overscan: 1,
      scrollTop: 300,
      viewportHeight: 300,
    })).toEqual({
      start: 1,
      end: 4,
      visibleStart: 2,
      visibleEnd: 3,
      top: 100,
      bottom: 500,
      total: 1_500,
    });
  });

  it("keeps the final item visible for bottom and overscrolled positions", () => {
    expect(computeVariableListWindow({
      heights: [100, 100], overscan: 0, scrollTop: 500, viewportHeight: 100,
    })).toMatchObject({
      start: 1, end: 2, visibleStart: 1, visibleEnd: 2, bottom: 0, total: 200,
    });
  });
});

describe("variableListMeasurementScrollAdjustment", () => {
  it("preserves content above the viewport and follows growth while pinned", () => {
    expect(variableListMeasurementScrollAdjustment({
      delta: 120, index: 1, pinnedToEnd: false, visibleStart: 2,
    })).toBe(120);
    expect(variableListMeasurementScrollAdjustment({
      delta: 120, index: 2, pinnedToEnd: false, visibleStart: 2,
    })).toBe(0);
    expect(variableListMeasurementScrollAdjustment({
      delta: 120, index: 3, pinnedToEnd: true, visibleStart: 2,
    })).toBe(120);
  });
});
