import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

import {
  parseSpreadsheetSheet,
  readSpreadsheetSheetNames,
  readSpreadsheetWindow,
} from "./spreadsheet-parser";

describe("spreadsheet parser", () => {
  it("selects one sheet and preserves merged cells in the visible window", () => {
    const summary = XLSX.utils.aoa_to_sheet([["Merged", ""], ["", ""], ["Tail", "Value"]]);
    summary["!merges"] = [XLSX.utils.decode_range("A1:B2")];
    const data = XLSX.utils.aoa_to_sheet([["Other sheet"]]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, summary, "Summary");
    XLSX.utils.book_append_sheet(workbook, data, "Data");
    const source = new Uint8Array(XLSX.write(workbook, { type: "array", bookType: "xlsx" }));

    expect(readSpreadsheetSheetNames(source)).toEqual(["Summary", "Data"]);
    const parsed = parseSpreadsheetSheet(source, "Summary");
    expect(parsed.name).toBe("Summary");
    expect(parsed.rowCount).toBe(3);
    expect(parsed.columnCount).toBe(2);
    expect(readSpreadsheetWindow(parsed, {
      rowStart: 0,
      rowEnd: 2,
      columnStart: 0,
      columnEnd: 2,
    })).toEqual([{
      row: 0,
      column: 0,
      rowSpan: 2,
      columnSpan: 2,
      value: "Merged",
    }]);
  });
});
