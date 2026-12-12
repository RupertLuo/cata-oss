// Boundary: Pure frozen-Markdown table parser for this Skill; validates delivery matrices without reading DOCX, evidence, or host state.

const MAX_TABLE_COLUMNS = 6;

function splitMarkdownRow(line) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);

  const cells = [];
  let current = "";
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === "\\") {
      current += character;
      escaped = true;
    } else if (character === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isDelimiterRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell.trim()));
}

function previousNonblank(lines, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (lines[cursor].trim()) return lines[cursor].trim();
  }
  return "";
}

function nextNonblank(lines, index) {
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    if (lines[cursor].trim()) return lines[cursor].trim();
  }
  return "";
}

export function normalizeTableCell(value) {
  return String(value ?? "")
    .replace(/<br\s*\/?>/giu, " ")
    .replace(/!?(\[([^\]]+)\])\([^\s)]+(?:\s+"[^"]*")?\)/gu, "$2")
    .replace(/<[^>]+>/gu, "")
    .replace(/\*\*|__|~~|`/gu, "")
    .replace(/\\([\\|`*_{}\[\]()#+.!-])/gu, "$1")
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/\s+/gu, " ")
    .trim();
}

export function parseMarkdownTables(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/u);
  const tables = [];
  for (let index = 0; index < lines.length - 1; index += 1) {
    const tableNumber = tables.length + 1;
    const header = splitMarkdownRow(lines[index]);
    const delimiter = splitMarkdownRow(lines[index + 1]);
    if (!lines[index].includes("|") || !isDelimiterRow(delimiter)) continue;
    if (header.length !== delimiter.length) {
      throw new Error(`Frozen Markdown table ${tableNumber} has inconsistent header width`);
    }
    const caption = previousNonblank(lines, index);
    if (!/^表\s*\d+\s*[：:]\s*\S/u.test(caption)) {
      throw new Error(`Frozen Markdown table ${tableNumber} is missing an adjacent caption before content approval`);
    }

    const matrix = [header];
    index += 2;
    while (index < lines.length && lines[index].includes("|")) {
      const row = splitMarkdownRow(lines[index]);
      if (row.length !== header.length) {
        throw new Error(
          `Frozen Markdown table ${tableNumber} row ${matrix.length + 1} has ${row.length} cells; expected ${header.length}`,
        );
      }
      matrix.push(row);
      index += 1;
    }
    index -= 1;

    const sourceLine = nextNonblank(lines, index);
    if (!/^(?:资料|数据)?来源\s*[：:]\s*\S/u.test(sourceLine)) {
      throw new Error(`Frozen Markdown table ${tableNumber} is missing an adjacent source line before content approval`);
    }

    const normalized = matrix.map((row) => row.map(normalizeTableCell));
    if (normalized[0].length > MAX_TABLE_COLUMNS) {
      throw new Error(
        `Frozen Markdown table ${tableNumber} has ${normalized[0].length} columns; split it into tables of at most ${MAX_TABLE_COLUMNS} columns before content approval`,
      );
    }
    if (normalized.length < 2) {
      throw new Error(`Frozen Markdown table ${tableNumber} has no body rows`);
    }
    for (let row = 0; row < normalized.length; row += 1) {
      for (let column = 0; column < normalized[row].length; column += 1) {
        if (!normalized[row][column]) {
          throw new Error(
            `Frozen Markdown table ${tableNumber} row ${row + 1} column ${column + 1} is empty; use an explicit marker such as — or 未披露`,
          );
        }
      }
    }
    tables.push(normalized);
  }
  if (tables.length === 0) {
    throw new Error("Frozen Markdown must contain at least one non-empty comparison table before content approval");
  }
  return tables;
}
