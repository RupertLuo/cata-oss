import { read, utils, write } from "xlsx";
import { CSV_MAX_BYTES, CSV_WORKBOOK_MAX_BYTES, CSV_MAX_ROWS, CSV_MAX_COLUMNS, CSV_MAX_CELLS, CSV_LIMIT_MESSAGE, validateCsvShape } from "./delimited-limits.mjs";

// Main owns the source format. The spreadsheet renderer continues to exchange XLSX packages;
// only the canonical CSV bytes are hashed and atomically written to the user's file.
export function importDelimitedWorkbook(bytes, { delimiter = "," } = {}) {
  if (bytes.length > CSV_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("CSV 编辑目前需要 UTF-8 编码，请先用默认应用另存为 UTF-8。");
  }
  if (text.includes("\0")) throw new Error("CSV 文件包含不支持的二进制内容。");
  if (![",", "\t"].includes(delimiter)) throw new Error("Invalid delimiter");
  validateCsvShape(text, delimiter);
  const format = {
    delimiter,
    newline: text.match(/\r\n|\n|\r/u)?.[0] ?? "\n",
    trailingNewline: /[\r\n]$/u.test(text),
    bom,
  };
  const workbook = text.length
    ? read(text, { type: "string", raw: true, FS: format.delimiter })
    : utils.book_new();
  if (!workbook.SheetNames.length) {
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([]), "Sheet1");
  }
  const output = Buffer.from(write(workbook, { type: "buffer", bookType: "xlsx" }));
  if (output.length > CSV_WORKBOOK_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  return { format, bytes: output };
}

export function exportDelimitedWorkbook(bytes, format) {
  if (bytes.length > CSV_WORKBOOK_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  const workbook = read(bytes, { type: "buffer", sheetRows: CSV_MAX_ROWS + 1 });
  if (workbook.SheetNames.length !== 1) {
    throw new Error("CSV 只能保存一个工作表，请保留单个工作表后再保存。");
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const range = utils.decode_range(sheet["!fullref"] ?? sheet["!ref"] ?? "A1");
  if (range.e.r >= CSV_MAX_ROWS || range.e.c >= CSV_MAX_COLUMNS
      || (range.e.r + 1) * (range.e.c + 1) > CSV_MAX_CELLS) throw new Error(CSV_LIMIT_MESSAGE);
  for (const [address, cell] of Object.entries(sheet)) {
    if (!address.startsWith("!") && cell.f && cell.v == null) {
      throw new Error("CSV 无法保存尚未计算的公式，请先将公式替换为结果值。");
    }
  }
  let text = utils.sheet_to_csv(sheet, { FS: format.delimiter, RS: format.newline });
  if (format.trailingNewline) text += format.newline;
  const result = Buffer.from(`${format.bom ? "\ufeff" : ""}${text}`, "utf8");
  if (result.length > CSV_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  return result;
}

/** Legacy BIFF is converted in the same bounded worker, solely for Office viewing. */
export function importLegacyWorkbook(bytes) {
  if (bytes.length > CSV_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  const workbook = read(bytes, { type: "buffer", sheetRows: CSV_MAX_ROWS + 1, cellFormula: true, sheetStubs: true });
  if (workbook.SheetNames.length > 32) throw new Error("工作表数量超出预览上限。");
  let cells = 0;
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    const range = utils.decode_range(sheet["!fullref"] ?? sheet["!ref"] ?? "A1");
    cells += (range.e.r + 1) * (range.e.c + 1);
    if (range.e.r >= CSV_MAX_ROWS || range.e.c >= CSV_MAX_COLUMNS || cells > CSV_MAX_CELLS)
      throw new Error(CSV_LIMIT_MESSAGE);
  }
  const output = Buffer.from(write(workbook, { type: "buffer", bookType: "xlsx" }));
  if (output.length > CSV_WORKBOOK_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
  return { bytes: output };
}
