import { afterAll, describe, expect, it } from "vitest";

import { emitPerformanceProcessMetrics } from "./process-metrics";
import { createSyntheticPdf, createSyntheticWorkbook } from "./performance-fixtures";
import { parseSpreadsheetSheet, readSpreadsheetSheetNames, readSpreadsheetWindow } from "./spreadsheet-parser";

const profile = process.env.CATALYST_PERFORMANCE_PROFILE === "stress" ? "stress" : "smoke";
const scenario = process.env.CATALYST_PERFORMANCE_SCENARIO;
const seed = Number(process.env.CATALYST_PERFORMANCE_SEED ?? 0x5eed1234) >>> 0;

afterAll(() => emitPerformanceProcessMetrics("document-source-test"));

describe("real document parser performance fixtures", () => {
  it.runIf(scenario === "documents")("generates and parses synthetic PDF and XLSX sources", async () => {
    const pageCount = profile === "stress" ? 250 : 40;
    const pdfBytes = createSyntheticPdf(pageCount, seed);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
      data: pdfBytes,
      useSystemFonts: true,
    });
    try {
      const document = await loadingTask.promise;
      expect(document.numPages).toBe(pageCount);
      for (const pageNumber of [1, pageCount]) {
        const page = await document.getPage(pageNumber);
        try {
          const text = await page.getTextContent();
          expect(text.items.some((item) => "str" in item && item.str.includes(`Synthetic page ${pageNumber}`))).toBe(true);
        } finally {
          page.cleanup();
        }
      }
    } finally {
      await loadingTask.destroy();
    }

    const rowCount = profile === "stress" ? 20_000 : 2_000;
    const columnCount = 12;
    const xlsxBytes = createSyntheticWorkbook(rowCount, columnCount, seed);
    expect(readSpreadsheetSheetNames(xlsxBytes)).toEqual(["Synthetic"]);
    const sheet = parseSpreadsheetSheet(xlsxBytes, "Synthetic");
    expect(sheet.rowCount).toBe(rowCount);
    expect(sheet.columnCount).toBe(columnCount);
    const window = readSpreadsheetWindow(sheet, {
      rowStart: rowCount - 20, rowEnd: rowCount, columnStart: 0, columnEnd: columnCount,
    });
    expect(window).toHaveLength(20 * columnCount);
    expect(window.at(-1)?.value).toBe(`synthetic-${seed}-${rowCount - 1}-${columnCount - 1}`);
  });
});
