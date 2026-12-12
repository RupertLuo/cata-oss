import { describe, expect, it } from "vitest";

import {
  clampPreviewZoom,
  formatPreviewZoomPercent,
  parsePreviewZoomPercent,
  previewZoomFromWheel,
} from "./preview-zoom";

describe("preview zoom percentages", () => {
  it.each([
    ["83", 0.83],
    [" 83% ", 0.83],
    ["24", 0.25],
    ["401%", 4],
  ])("parses and clamps %j", (draft, expected) => {
    expect(parsePreviewZoomPercent(draft)).toBe(expected);
  });

  it.each(["", " ", "83.5", "+83", "-83", "83 percent", "Infinity", "NaN"])(
    "rejects %j",
    (draft) => {
      expect(parsePreviewZoomPercent(draft)).toBeNull();
    },
  );

  it("clamps and formats committed zoom", () => {
    expect(clampPreviewZoom(0.1)).toBe(0.25);
    expect(clampPreviewZoom(5)).toBe(4);
    expect(formatPreviewZoomPercent(0.834)).toBe("83%");
  });
});

describe("preview wheel zoom", () => {
  it("turns a small pixel delta into a small continuous zoom change", () => {
    expect(previewZoomFromWheel(1, -4, WheelEvent.DOM_DELTA_PIXEL)).toBeCloseTo(1.006018, 5);
  });

  it("normalizes line deltas", () => {
    expect(previewZoomFromWheel(1, -1, WheelEvent.DOM_DELTA_LINE)).toBeCloseTo(1.02429, 5);
  });

  it("caps a single large event", () => {
    expect(previewZoomFromWheel(1, -1_000, WheelEvent.DOM_DELTA_PIXEL)).toBeCloseTo(1.061837, 5);
    expect(previewZoomFromWheel(1, 1_000, WheelEvent.DOM_DELTA_PIXEL)).toBeCloseTo(0.941765, 5);
  });

  it("keeps zero movement unchanged and clamps global bounds", () => {
    expect(previewZoomFromWheel(1, 0, WheelEvent.DOM_DELTA_PIXEL)).toBe(1);
    expect(previewZoomFromWheel(4, -40, WheelEvent.DOM_DELTA_PIXEL)).toBe(4);
    expect(previewZoomFromWheel(0.25, 40, WheelEvent.DOM_DELTA_PIXEL)).toBe(0.25);
  });
});
