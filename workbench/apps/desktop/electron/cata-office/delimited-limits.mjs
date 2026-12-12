export const CSV_MAX_BYTES = 8 * 1024 * 1024;
export const CSV_WORKBOOK_MAX_BYTES = 32 * 1024 * 1024;
export const CSV_MAX_ROWS = 50_000;
export const CSV_MAX_COLUMNS = 256;
export const CSV_MAX_CELLS = 250_000;
export const CSV_LIMIT_MESSAGE = "CSV 超出内嵌编辑上限，请缩小文件或使用默认应用打开。";

// Count fields without allocating cells. Quoted commas/newlines are content.
export function validateCsvShape(text, delimiter = ",") {
  let quoted = false, fieldStart = true, rows = 1, columns = 1, widest = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else quoted = false;
      }
      continue;
    }
    if (ch === '"' && fieldStart) { quoted = true; fieldStart = false; continue; }
    if (ch === delimiter) { columns += 1; widest = Math.max(widest, columns); fieldStart = true; }
    else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      if (i + 1 < text.length) rows += 1;
      columns = 1; fieldStart = true;
    } else { fieldStart = false; }
    if (rows > CSV_MAX_ROWS || columns > CSV_MAX_COLUMNS || rows * widest > CSV_MAX_CELLS) throw new Error(CSV_LIMIT_MESSAGE);
  }
}
