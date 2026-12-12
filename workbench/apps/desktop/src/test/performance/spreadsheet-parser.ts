import * as XLSX from "xlsx";

// Parser retained for the synthetic document benchmark, not the product editor.
export interface SpreadsheetWindow {
  rowStart: number;
  rowEnd: number;
  columnStart: number;
  columnEnd: number;
}

export interface SpreadsheetCell {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  value: string;
}

export interface ParsedSpreadsheetSheet {
  columnCount: number;
  name: string;
  rowCount: number;
  worksheet: XLSX.WorkSheet;
  merges: NonNullable<XLSX.WorkSheet["!merges"]>;
}

export function readSpreadsheetSheetNames(source: Uint8Array): string[] {
  return XLSX.read(source, { type: "array", bookSheets: true }).SheetNames;
}

export function parseSpreadsheetSheet(
  source: Uint8Array,
  sheetName: string,
): ParsedSpreadsheetSheet {
  const workbook = XLSX.read(source, { type: "array", sheets: sheetName });
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) throw new Error("spreadsheet_sheet_missing");
  const range = worksheet["!ref"]
    ? XLSX.utils.decode_range(worksheet["!ref"] as string)
    : { s: { r: 0, c: 0 }, e: { r: -1, c: -1 } };
  return {
    name: sheetName,
    worksheet,
    merges: worksheet["!merges"] ?? [],
    rowCount: Math.max(0, range.e.r + 1),
    columnCount: Math.max(0, range.e.c + 1),
  };
}

export function readSpreadsheetWindow(
  sheet: ParsedSpreadsheetSheet,
  window: SpreadsheetWindow,
): SpreadsheetCell[] {
  const cells: SpreadsheetCell[] = [];
  for (let row = window.rowStart; row < window.rowEnd; row += 1) {
    for (let column = window.columnStart; column < window.columnEnd; column += 1) {
      const merge = sheet.merges.find((candidate) => (
        candidate.s.r <= row && candidate.e.r >= row
        && candidate.s.c <= column && candidate.e.c >= column
      ));
      const visibleRow = merge ? Math.max(merge.s.r, window.rowStart) : row;
      const visibleColumn = merge ? Math.max(merge.s.c, window.columnStart) : column;
      if (row !== visibleRow || column !== visibleColumn) continue;
      const sourceCell = merge?.s ?? { r: row, c: column };
      const cell = sheet.worksheet[XLSX.utils.encode_cell(sourceCell)];
      cells.push({
        row,
        column,
        rowSpan: merge ? Math.min(merge.e.r + 1, window.rowEnd) - visibleRow : 1,
        columnSpan: merge ? Math.min(merge.e.c + 1, window.columnEnd) - visibleColumn : 1,
        value: cell?.w ?? (cell?.v === undefined || cell.v === null ? "" : String(cell.v)),
      });
    }
  }
  return cells;
}
