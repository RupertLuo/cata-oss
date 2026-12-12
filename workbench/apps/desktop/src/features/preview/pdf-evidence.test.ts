import { describe, expect, it } from "vitest";
import { pdfQuoteBoxes } from "./pdf-evidence";

describe("PDF source anchors", () => {
  const viewport = [1, 0, 0, -1, 0, 840];
  const items = [
    {
      str: "Revenue 2025",
      transform: [12, 0, 0, 12, 20, 700],
      width: 100,
      height: 12,
    },
    {
      str: "100 million",
      transform: [12, 0, 0, 12, 130, 700],
      width: 80,
      height: 12,
    },
  ];
  it("matches actual text across runs with normalized whitespace, and refuses absent quotes", () => {
    expect(pdfQuoteBoxes(items, "2025 １００ million", viewport)).toHaveLength(
      2,
    );
    expect(pdfQuoteBoxes(items, "200 million", viewport)).toEqual([]);
    expect(pdfQuoteBoxes(items, " ", viewport)).toEqual([]);
    expect(pdfQuoteBoxes(items, "Revenue", viewport)[0]).toMatchObject({
      left: 20,
      width: 100,
    });
  });
  it("transforms rotated text and rejects invalid geometry", () => {
    const item = { ...items[0], transform: [0, 12, -12, 0, 20, 700] };
    const [box] = pdfQuoteBoxes([item], "Revenue", viewport);
    expect(box.width).toBeCloseTo(12);
    expect(box.height).toBe(100);
    expect(pdfQuoteBoxes(items, "Revenue", [NaN, 0, 0, 1, 0, 0])).toEqual([]);
  });
});
