import { describe, expect, it } from "vitest";

import { boundedPdfOutputScale, boundedPdfScale } from "./pdf-canvas-budget";

describe("PDF canvas budgets", () => {
  it("reduces pathological page dimensions before layout", () => {
    expect(
      boundedPdfScale({ width: 20_000, height: 10_000, requestedScale: 1.5 }),
    ).toBeCloseTo(0.2048);
  });

  it("caps device scaling by total canvas pixels", () => {
    expect(
      boundedPdfOutputScale({ width: 4_096, height: 4_096, desiredScale: 3 }),
    ).toBeCloseTo(Math.sqrt(2));
  });

  it("uses Retina pixels without enlarging the CSS page and can reduce oversized pages", () => {
    expect(
      boundedPdfOutputScale({ width: 400, height: 600, desiredScale: 2 }),
    ).toBe(2);
    const budget = 4 * 1024 * 1024;
    const scale = boundedPdfOutputScale({
      width: 4000,
      height: 6000,
      desiredScale: 2,
      maxPixels: budget,
    });
    expect(scale).toBeLessThan(1);
    expect(
      Math.floor(4000 * scale) * Math.floor(6000 * scale),
    ).toBeLessThanOrEqual(budget);
    expect(() =>
      boundedPdfOutputScale({
        width: 400,
        height: 600,
        desiredScale: Infinity,
      }),
    ).toThrow("pdf_canvas_dimensions_invalid");
  });

  it("rejects invalid page dimensions", () => {
    expect(() =>
      boundedPdfScale({
        width: Number.POSITIVE_INFINITY,
        height: 10,
        requestedScale: 1,
      }),
    ).toThrow("pdf_page_dimensions_invalid");
  });
});
