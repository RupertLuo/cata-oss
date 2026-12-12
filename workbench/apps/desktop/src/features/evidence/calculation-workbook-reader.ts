import * as XLSX from "xlsx";
import type { ParsingOptions, WorkBook } from "xlsx";
import type { CalculationRange } from "./calculation-evidence";
import { openCalculationWorkbookPackage } from "./calculation-read-budget";
import {
  escapeXml,
  selectWorksheetXml,
  workbookPartTypes,
  worksheetParts,
  type WorksheetSelection,
} from "./calculation-xml-selection";

export interface CalculationReadStats {
  inflatedParts: string[];
  expandedBytes: number;
  decodedSheets: string[];
  scannedCells: number;
  retainedCells: number;
}
type Part = { name: string; type: 2; content: Uint8Array };
type Package = { files: Record<string, Part> };
type ParseZip = (zip: Package, options: ParsingOptions) => WorkBook;

// parse_zip is a public SheetJS export (missing from its bundled declarations).
// CJS tools and the browser ESM build expose it on different namespace shapes.
function decodePackage(zip: Package, options: ParsingOptions): WorkBook {
  const api = XLSX as unknown as {
    parse_zip?: ParseZip;
    default?: { parse_zip?: ParseZip };
  };
  const parse = api.parse_zip ?? api.default?.parse_zip;
  if (!parse) throw new Error("当前表格解码器不支持按部件读取。");
  return parse(zip, {
    cellFormula: false,
    cellHTML: false,
    cellText: false,
    WTF: true,
    ...options,
  });
}
const decode = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const encode = (text: string) => new TextEncoder().encode(text);
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC_REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** The original package is immutable. Only a disposable, selected-cell projection is decoded. */
export async function readSelectedWorkbook(
  bytes: Uint8Array,
  ranges: CalculationRange[],
  signal?: AbortSignal,
  stats?: CalculationReadStats,
) {
  const archive = await openCalculationWorkbookPackage(bytes, signal);
  const files: Package["files"] = Object.create(null);
  const add = (name: string, content: Uint8Array) => {
    files[name] = { name, type: 2, content };
  };
  const typesBytes = await archive.read("[Content_Types].xml");
  const types = workbookPartTypes(decode(typesBytes));
  if (!/^xl\/[^/]+\.xml$/.test(types.workbook))
    throw new Error("不支持此工作簿主部件位置。");
  const workbookBytes = await archive.read(types.workbook);
  const relsPath = types.workbook.replace(/([^/]+)$/, "_rels/$1.rels");
  const relsBytes = await archive.read(relsPath);
  add("[Content_Types].xml", typesBytes);
  add(types.workbook, workbookBytes);
  // bookSheets exits before SST/styles; no worksheet, style or shared string is decoded here.
  const metadata = decodePackage({ files }, { bookSheets: true });
  const { sheets, relationships } = worksheetParts(
    decode(workbookBytes),
    decode(relsBytes),
    types.workbook,
  );
  if (
    metadata.SheetNames.length !== sheets.size ||
    metadata.SheetNames.some(
      (name, index) => [...sheets.keys()][index] !== name,
    )
  )
    throw new Error("工作表元数据不一致，未猜测来源。");
  const selectedRanges = new Map<string, CalculationRange[]>();
  for (const range of ranges) {
    const name =
      range.sheet ??
      (metadata.SheetNames.length === 1 ? metadata.SheetNames[0] : undefined);
    if (!name || !sheets.has(name))
      throw new Error("未指定唯一、存在的原始工作表。");
    const list = selectedRanges.get(name) ?? [];
    list.push(range);
    selectedRanges.set(name, list);
  }
  // Use validated, absolute package targets so the decoder never guesses between relative aliases.
  add(
    relsPath,
    encode(
      `<Relationships xmlns="${REL}">${[...relationships].map(([id, path]) => `<Relationship Id="${escapeXml(id)}" Type="${DOC_REL}/worksheet" Target="/${escapeXml(path)}"/>`).join("")}</Relationships>`,
    ),
  );
  const selections = new Map<string, WorksheetSelection>();
  const keptTypes = new Map([
    [types.workbook, types.parts.get(types.workbook)!],
  ]);
  for (const [name, selected] of selectedRanges) {
    const path = sheets.get(name)!;
    if (
      types.parts.get(path) !==
      "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"
    )
      throw new Error("所引工作表的部件类型不匹配。");
    const selection = selectWorksheetXml(
      decode(await archive.read(path)),
      selected,
    );
    selections.set(name, selection);
    add(path, encode(selection.xml));
    keptTypes.set(path, types.parts.get(path)!);
  }
  const needsStrings = [...selections.values()].some(
    (selection) => selection.needsStrings,
  );
  for (const suffix of ["styles", ...(needsStrings ? ["sharedStrings"] : [])]) {
    const matches = [...types.parts].filter(
      ([, type]) =>
        type ===
        `application/vnd.openxmlformats-officedocument.spreadsheetml.${suffix}+xml`,
    );
    if (matches.length > 1 || (suffix === "sharedStrings" && !matches.length))
      throw new Error("工作簿字符串或格式部件不明确。");
    for (const [path, type] of matches) {
      if (!/^xl\/[^/]+\.xml$/.test(path))
        throw new Error("不支持此工作簿字符串或格式部件位置。");
      add(path, await archive.read(path));
      keptTypes.set(path, type);
    }
  }
  add(
    "[Content_Types].xml",
    encode(
      `<Types xmlns="${CT}">${[...keptTypes].map(([path, type]) => `<Override PartName="/${escapeXml(path)}" ContentType="${escapeXml(type)}"/>`).join("")}</Types>`,
    ),
  );
  if (signal?.aborted) throw new Error("计算来源读取已取消。");
  const workbook = decodePackage(
    { files },
    {
      sheets: [...selectedRanges.keys()].map((name) =>
        metadata.SheetNames.indexOf(name),
      ),
      sheetStubs: true,
    },
  );
  for (const name of selectedRanges.keys())
    if (!workbook.Sheets[name]) throw new Error("所选工作表未被完整解码。");
  if (stats)
    Object.assign(stats, {
      ...archive.stats,
      decodedSheets: [...selectedRanges.keys()],
      scannedCells: [...selections.values()].reduce(
        (n, selection) => n + selection.scannedCells,
        0,
      ),
      retainedCells: [...selections.values()].reduce(
        (n, selection) => n + selection.retainedCells,
        0,
      ),
    });
  return { workbook, selections };
}
