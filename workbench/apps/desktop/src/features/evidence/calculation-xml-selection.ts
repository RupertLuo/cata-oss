// A narrow OOXML projection, not a value/formula engine. SAX validates XML and
// retains only requested original cells; SheetJS remains the type/SST decoder.
import { SaxesParser, type SaxesTagNS } from "saxes";
import { utils } from "xlsx";
import type { CalculationRange } from "./calculation-evidence";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC_REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const error = () =>
  new Error("工作簿原始 XML 或引用关系不明确，未猜测单元格来源。");
const attr = (tag: SaxesTagNS, name: string, uri = "") =>
  Object.values(tag.attributes).find((a) => a.local === name && a.uri === uri)
    ?.value;
export const escapeXml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
function scan(
  xml: string,
  handlers: {
    open?(tag: SaxesTagNS, parent?: SaxesTagNS): void;
    close?(tag: SaxesTagNS): void;
    text?(text: string): void;
  },
) {
  const parser = new SaxesParser({ xmlns: true, position: false });
  const stack: SaxesTagNS[] = [];
  parser.on("doctype", () => {
    throw error();
  });
  parser.on("error", () => {
    throw error();
  });
  parser.on("opentag", (tag) => {
    if (stack.length >= 64) throw error();
    handlers.open?.(tag, stack.at(-1));
    stack.push(tag);
  });
  parser.on("closetag", (tag) => {
    handlers.close?.(tag);
    stack.pop();
  });
  parser.on("text", (text) => handlers.text?.(text));
  parser.on("cdata", (text) => handlers.text?.(text));
  parser.write(xml).close();
}
export function workbookPartTypes(xml: string) {
  const parts = new Map<string, string>();
  scan(xml, {
    open(tag, parent) {
      if (
        tag.uri === CT &&
        tag.local === "Override" &&
        parent?.local === "Types"
      ) {
        const path = attr(tag, "PartName"),
          type = attr(tag, "ContentType");
        if (!path?.startsWith("/") || !type) throw error();
        if (parts.has(path.slice(1))) throw error();
        parts.set(path.slice(1), type);
      }
    },
  });
  const workbooks = [...parts].filter(([, type]) =>
    /spreadsheetml\.(sheet|template)\.main\+xml$|ms-excel\.(sheet|template)\.macroEnabled\.main\+xml$/.test(
      type,
    ),
  );
  if (workbooks.length !== 1) throw error();
  return { parts, workbook: workbooks[0][0] };
}
export function resolveWorkbookPart(from: string, target: string) {
  if (!target || /[\\:#?\0]/.test(target) || target.startsWith("//"))
    throw error();
  const parts = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of target.replace(/^\//, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw error();
      parts.pop();
    } else parts.push(part);
  }
  if (!parts.length) throw error();
  return parts.join("/");
}
export function worksheetParts(
  workbookXml: string,
  relsXml: string,
  workbookPath: string,
) {
  const ids = new Map<string, string>();
  scan(relsXml, {
    open(tag, parent) {
      if (
        tag.uri === REL &&
        tag.local === "Relationship" &&
        parent?.local === "Relationships"
      ) {
        const id = attr(tag, "Id"),
          target = attr(tag, "Target"),
          type = attr(tag, "Type");
        if (type !== `${DOC_REL}/worksheet`) return;
        if (!id || !target || attr(tag, "TargetMode") || ids.has(id))
          throw error();
        const path = resolveWorkbookPart(workbookPath, target);
        if (!/^xl\/worksheets\/[^/]+\.xml$/.test(path)) throw error();
        ids.set(id, path);
      }
    },
  });
  const sheets = new Map<string, string>();
  scan(workbookXml, {
    open(tag, parent) {
      if (
        tag.uri === MAIN &&
        tag.local === "sheet" &&
        parent?.local === "sheets"
      ) {
        const name = attr(tag, "name"),
          id = attr(tag, "id", DOC_REL);
        if (!name || !id || !ids.has(id) || sheets.has(name)) throw error();
        sheets.set(name, ids.get(id)!);
      }
    },
  });
  if (sheets.size < 1 || sheets.size > 8) throw error();
  return { sheets, relationships: ids };
}

export interface SelectedCellMetadata {
  hasFormula: boolean;
  hasCache: boolean;
  formula?: string;
  formulaKind?: "shared" | "array";
  formulaSource?: string;
  formulaRange?: string;
  sharedId?: string;
}
export interface WorksheetSelection {
  xml: string;
  bounds: { s: { r: number; c: number }; e: { r: number; c: number } };
  metadata: Map<string, SelectedCellMetadata>;
  needsStrings: boolean;
  scannedCells: number;
  retainedCells: number;
}
function point(address: string) {
  if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address)) throw error();
  const p = utils.decode_cell(address);
  if (p.r > 1048575 || p.c > 16383) throw error();
  return p;
}
function rangeBounds(ref: string) {
  const pair = ref.split(":");
  if (pair.length > 2) throw error();
  const s = point(pair[0]),
    e = point(pair[1] ?? pair[0]);
  if (s.r > e.r || s.c > e.c) throw error();
  return { s, e };
}

export function selectWorksheetXml(
  xml: string,
  ranges: CalculationRange[],
): WorksheetSelection {
  const wanted = new Set<string>();
  for (const range of ranges)
    for (let r = range.startRow - 1; r < range.endRow; r++)
      for (let c = range.startColumn - 1; c < range.endColumn; c++) {
        wanted.add(utils.encode_cell({ r, c }));
        if (wanted.size > 4096) throw new Error("计算所选单元格超过预算。");
      }
  // A bounded point index: query formula ownership only at selected coordinates.
  // Bounding boxes prune empty intersections without N-formulas × N-selected-cells scans.
  type Point = { r: number; c: number; address: string };
  type Node = {
    s: { r: number; c: number };
    e: { r: number; c: number };
    points?: Point[];
    left?: Node;
    right?: Node;
  };
  const index = (points: Point[]): Node => {
    const s = { r: Infinity, c: Infinity },
      e = { r: -1, c: -1 };
    for (const p of points) {
      s.r = Math.min(s.r, p.r);
      s.c = Math.min(s.c, p.c);
      e.r = Math.max(e.r, p.r);
      e.c = Math.max(e.c, p.c);
    }
    if (points.length <= 8) return { s, e, points };
    const axis = e.r - s.r >= e.c - s.c ? "r" : "c";
    points.sort((a, b) => a[axis] - b[axis]);
    const middle = points.length >>> 1;
    return {
      s,
      e,
      left: index(points.slice(0, middle)),
      right: index(points.slice(middle)),
    };
  };
  const selectedIndex = index(
    [...wanted].map((address) => ({ ...point(address), address })),
  );
  const affected = (ref: string) => {
    const bounds = rangeBounds(ref),
      out: string[] = [];
    const visit = (node: Node) => {
      if (
        node.s.r > bounds.e.r ||
        node.e.r < bounds.s.r ||
        node.s.c > bounds.e.c ||
        node.e.c < bounds.s.c
      )
        return;
      if (node.points) {
        for (const p of node.points)
          if (
            p.r >= bounds.s.r &&
            p.r <= bounds.e.r &&
            p.c >= bounds.s.c &&
            p.c <= bounds.e.c
          )
            out.push(p.address);
      } else {
        visit(node.left!);
        visit(node.right!);
      }
    };
    visit(selectedIndex);
    return out;
  };
  const metadata = new Map<string, SelectedCellMetadata>(),
    retained = new Map<number, string[]>(),
    inherit = new Map<string, SelectedCellMetadata>();
  let row = -1,
    column = -1,
    scannedCells = 0,
    needsStrings = false,
    bounds = { s: { r: Infinity, c: Infinity }, e: { r: -1, c: -1 } };
  let cell:
    | {
        address: string;
        type?: string;
        selected: boolean;
        xml: string;
        hasCache: boolean;
        hasFormula: boolean;
        formula?: string;
        kind?: "shared" | "array";
        sharedId?: string;
      }
    | undefined;
  let formula:
    | {
        kind?: "shared" | "array";
        ref?: string;
        source: string;
        targets: string[];
        text: string;
        sharedId?: string;
      }
    | undefined;
  let valueDepth = 0,
    formulaDepth = 0;
  scan(xml, {
    open(tag, parent) {
      if (tag.uri !== MAIN) {
        if (cell?.selected) throw error();
        return;
      }
      if (tag.local === "row" && parent?.local === "sheetData") {
        const explicit = attr(tag, "r");
        row = explicit ? Number(explicit) - 1 : row + 1;
        column = -1;
        if (!Number.isInteger(row) || row < 0 || row > 1048575) throw error();
      }
      if (tag.local === "c" && parent?.local === "row") {
        const address =
            attr(tag, "r") ?? utils.encode_cell({ r: row, c: column + 1 }),
          p = point(address);
        if (p.r !== row) throw error();
        column = p.c;
        bounds = {
          s: { r: Math.min(bounds.s.r, row), c: Math.min(bounds.s.c, column) },
          e: { r: Math.max(bounds.e.r, row), c: Math.max(bounds.e.c, column) },
        };
        if (++scannedCells > 100000) throw error();
        const selected = wanted.has(address);
        if (selected && metadata.has(address)) throw error();
        const type = attr(tag, "t");
        if (
          selected &&
          type &&
          !["n", "s", "str", "inlineStr", "b", "e", "d", "z"].includes(type)
        )
          throw error();
        if (selected && type === "s") needsStrings = true;
        const attrs = selected
          ? Object.values(tag.attributes)
              .filter((a) => !a.uri && a.local !== "r")
              .map((a) => ` ${a.local}="${escapeXml(a.value)}"`)
              .join("")
          : "";
        cell = {
          address,
          type,
          selected,
          xml: selected ? `<c r="${address}"${attrs}>` : "",
          hasCache: false,
          hasFormula: false,
        };
        return;
      }
      if (!cell) return;
      if (tag.local === "f" && parent?.local === "c") {
        const kind = attr(tag, "t"),
          ref = attr(tag, "ref");
        cell.hasFormula = true;
        cell.sharedId = kind === "shared" ? attr(tag, "si") : undefined;
        cell.kind = kind === "array" || kind === "shared" ? kind : undefined;
        if (kind !== undefined && !["normal", "array", "shared"].includes(kind))
          throw error();
        if (kind === "array" && !ref) throw error();
        formula = {
          kind: cell.kind,
          sharedId: cell.sharedId,
          ref,
          source: cell.address,
          targets: ref && cell.kind ? affected(ref) : [],
          text: "",
        };
        formulaDepth = 1;
        return;
      }
      if (formulaDepth) {
        formulaDepth++;
        return;
      }
      if (tag.local === "v" && parent?.local === "c") {
        valueDepth = 1;
        // An explicit empty string cache is valid; an absent <v> is not a cache.
        if (cell.type === "str") cell.hasCache = true;
      } else if (valueDepth) valueDepth++;
      if (cell.selected)
        cell.xml += `<${tag.local}${Object.values(tag.attributes)
          .filter(
            (a) => !a.uri || a.uri === "http://www.w3.org/XML/1998/namespace",
          )
          .map(
            (a) =>
              ` ${a.uri ? `xml:${a.local}` : a.local}="${escapeXml(a.value)}"`,
          )
          .join("")}>`;
    },
    text(text) {
      if (formula) {
        if (formula.targets.length || cell?.selected) {
          formula.text += text;
          if (formula.text.length > 2000) throw error();
        }
      } else if (cell) {
        if (valueDepth && text.length) cell.hasCache = true;
        if (cell.selected) cell.xml += escapeXml(text);
      }
    },
    close(tag) {
      if (tag.uri !== MAIN || !cell) return;
      if (formulaDepth) {
        if (--formulaDepth === 0 && formula) {
          cell.formula = formula.text ? `=${formula.text}` : undefined;
          for (const address of formula.targets) {
            if (inherit.has(address))
              throw new Error("选中格存在重叠公式归属，未猜测公式。");
            inherit.set(address, {
              hasFormula: true,
              hasCache: false,
              formula: formula.text ? `=${formula.text}` : undefined,
              formulaKind: formula.kind,
              formulaSource: formula.source,
              formulaRange: formula.ref,
              sharedId: formula.sharedId,
            });
          }
          formula = undefined;
        }
        return;
      }
      if (tag.local === "c") {
        if (cell.selected) {
          metadata.set(cell.address, {
            hasFormula: cell.hasFormula,
            hasCache: cell.hasCache,
            formula: cell.formula,
            formulaKind: cell.kind,
            sharedId: cell.sharedId,
          });
          const list = retained.get(row) ?? [];
          list.push(cell.xml + "</c>");
          retained.set(row, list);
        }
        cell = undefined;
        return;
      }
      if (valueDepth) valueDepth--;
      if (cell.selected) cell.xml += `</${tag.local}>`;
    },
  });
  for (const [address, owner] of inherit) {
    const original = metadata.get(address);
    if (
      owner.formulaKind === "array" ||
      (original?.formulaKind === "shared" &&
        original.sharedId === owner.sharedId)
    )
      metadata.set(address, {
        ...owner,
        ...original,
        hasFormula: true,
        formula: original?.formula ?? owner.formula,
        formulaKind: owner.formulaKind,
        formulaSource: owner.formulaSource,
        formulaRange: owner.formulaRange,
      });
  }
  if (bounds.e.r < 0) throw new Error("来源工作表为空。");
  const data = [...retained]
    .sort((a, b) => a[0] - b[0])
    .map(([r, cells]) => `<row r="${r + 1}">${cells.join("")}</row>`)
    .join("");
  return {
    xml: `<worksheet xmlns="${MAIN}"><dimension ref="${utils.encode_range(bounds)}"/><sheetData>${data}</sheetData></worksheet>`,
    bounds,
    metadata,
    needsStrings,
    scannedCells,
    retainedCells: [...retained.values()].reduce(
      (n, cells) => n + cells.length,
      0,
    ),
  };
}
