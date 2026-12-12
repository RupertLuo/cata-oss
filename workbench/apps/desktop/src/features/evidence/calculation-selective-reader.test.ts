// @vitest-environment node
import { deflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  readCalculationTable,
  type CalculationReadStats,
} from "./calculation-table-reader";
import { resolveWorkbookPart } from "./calculation-xml-selection";
import { evaluateEvidenceCalculation } from "./calculation-evaluator";
import type {
  CalculationInput,
  EvidenceCalculation,
} from "./calculation-evidence";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
function packageBytes(parts: Record<string, string>) {
  const files: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const raw = Buffer.from(xml),
      data = deflateRawSync(raw),
      path = Buffer.from(name);
    const local = Buffer.alloc(30),
      directory = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(path.length, 26);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(raw.length, 24);
    directory.writeUInt16LE(path.length, 28);
    directory.writeUInt32LE(offset, 42);
    files.push(local, path, data);
    central.push(directory, path);
    offset += local.length + path.length + data.length;
  }
  const end = Buffer.alloc(22),
    count = Object.keys(parts).length;
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...files, ...central, end]));
}
function workbook(rows: string, extra: Record<string, string> = {}) {
  const parts = {
    "xl/workbook.xml": `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Inputs" sheetId="1" r:id="s1"/><sheet name="Unused" sheetId="2" r:id="s2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Type="${REL}/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="s2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`,
    // Intentionally invalid XML: the unused worksheet must never be expanded or parsed.
    "xl/worksheets/sheet2.xml": "<broken unused worksheet",
    ...extra,
  };
  const types: Record<string, string> = {
    "xl/workbook.xml": "sheet.main+xml",
    "xl/worksheets/sheet1.xml": "worksheet+xml",
    "xl/worksheets/sheet2.xml": "worksheet+xml",
    "xl/sharedStrings.xml": "sharedStrings+xml",
    "xl/styles.xml": "styles+xml",
  };
  return packageBytes({
    ...parts,
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${Object.keys(
      parts,
    )
      .filter((p) => types[p])
      .map(
        (p) => `<Override PartName="/${p}" ContentType="${TYPE}${types[p]}"/>`,
      )
      .join("")}</Types>`,
  });
}
function input(
  row: number,
  startColumn = 1,
  endColumn = startColumn,
): Extract<CalculationInput, { kind: "table" }> {
  return {
    id: "value",
    label: "原始值",
    kind: "table",
    source: { type: "artifact", path: "model.xlsx", digest: "a".repeat(64) },
    ranges: [
      { sheet: "Inputs", startRow: row, endRow: row, startColumn, endColumn },
    ],
    reduce: "sum",
  };
}
const stats = (): CalculationReadStats => ({
  inflatedParts: [],
  expandedBytes: 0,
  decodedSheets: [],
  scannedCells: 0,
  retainedCells: 0,
});

it("inflates a selected worksheet once, retains one original coordinate and does not decode another sheet", async () => {
  const rows = Array.from(
    { length: 1000 },
    (_, i) =>
      `<row r="${i + 1}"><c r="A${i + 1}"><f t="array" ref="A${i + 1}:A${i + 1}">1</f><v>1</v></c></row>`,
  ).join("");
  const bytes = workbook(rows),
    before = bytes.slice(),
    readStats = stats();
  const result = await readCalculationTable(
    bytes,
    "xlsx",
    [input(1000), { ...input(1000), id: "again" }],
    undefined,
    readStats,
  );
  expect(result.value[0]).toMatchObject({
    row: 1000,
    column: 1,
    raw: "1",
    formula: "=1",
    formulaKind: "array",
    formulaSource: "A1000",
    error: false,
  });
  expect(result.again).toEqual(result.value);
  expect(readStats).toMatchObject({
    decodedSheets: ["Inputs"],
    scannedCells: 1000,
    retainedCells: 1,
  });
  expect(readStats.inflatedParts).not.toContain("xl/worksheets/sheet2.xml");
  expect(new Set(readStats.inflatedParts).size).toBe(
    readStats.inflatedParts.length,
  );
  expect(bytes).toEqual(before);
});

it("keeps typed cache/string values and delegates SST rich text decoding to SheetJS", async () => {
  const bytes = workbook(
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="b"><v>1</v></c><c r="C1" t="str"><f>TEXT(12,"000")</f><v>012</v></c><c r="D1" t="e"><v>#DIV/0!</v></c><c r="E1" t="inlineStr"><is><t xml:space="preserve"> 汉字 &amp; 😀 </t></is></c></row>',
    {
      "xl/sharedStrings.xml": `<sst xmlns="${MAIN}" count="1" uniqueCount="1"><si><r><t>零</t></r><r><t>001</t></r></si></sst>`,
    },
  );
  const result = await readCalculationTable(bytes, "xlsx", [input(1, 1, 5)]);
  expect(result.value.map((c) => c.raw)).toEqual([
    "零001",
    "true",
    "012",
    "7",
    " 汉字 & 😀 ",
  ]);
  expect(result.value[2]).toMatchObject({
    formula: '=TEXT(12,"000")',
    error: false,
  });
  expect(result.value[3].error).toBe(true);
});

it.each(["shared", "array"] as const)(
  "keeps %s master ownership outside selected range, and rejects missing follower cache",
  async (kind) => {
    const master = `<c r="A1"><f t="${kind}" ${kind === "shared" ? 'si="0"' : ""} ref="A1:A3">1+1</f><v>2</v></c>`;
    const follower = kind === "shared" ? '<f t="shared" si="0"/>' : "";
    const bytes = workbook(
      `<row r="1">${master}</row><row r="2"><c r="A2">${follower}<v>2</v></c></row><row r="3"><c r="A3">${follower}</c></row>`,
    );
    const selected = input(2);
    selected.ranges[0].endRow = 3;
    const result = await readCalculationTable(bytes, "xlsx", [selected]);
    expect(result.value[0]).toMatchObject({
      raw: "2",
      formulaKind: kind,
      formulaSource: "A1",
      formula: "=1+1",
      error: false,
    });
    expect(result.value[1]).toMatchObject({
      raw: null,
      formulaKind: kind,
      formulaSource: "A1",
      error: true,
    });
    const calculation: EvidenceCalculation = {
      version: 1,
      inputs: [{ ...selected, reduce: "countNonEmpty" }],
      steps: [],
      result: { ref: "value", format: "integer", expected: "1" },
    };
    expect(() => evaluateEvidenceCalculation(calculation, result)).toThrow(
      /错误|缓存/,
    );
  },
);

it("marks an implicit array follower without a cell node as missing cache, never an ordinary blank", async () => {
  const bytes = workbook(
    '<row r="1"><c r="A1"><f t="array" ref="A1:A3">1</f><v>1</v></c></row><row r="3"><c r="B3"><v>1</v></c></row>',
  );
  const result = await readCalculationTable(bytes, "xlsx", [input(2)]);
  expect(result.value[0]).toMatchObject({
    raw: null,
    formulaKind: "array",
    formulaSource: "A1",
    error: true,
  });
});

it("distinguishes an explicit empty string formula cache from an absent cache", async () => {
  const bytes = workbook(
    '<row r="1"><c r="A1" t="str"><f>""</f><v/></c><c r="B1" t="str"><f>""</f></c><c r="C1"><f>1</f><v/></c></row>',
  );
  const result = await readCalculationTable(bytes, "xlsx", [input(1, 1, 3)]);
  expect(result.value.map((c) => ({ raw: c.raw, error: c.error }))).toEqual([
    { raw: "", error: false },
    { raw: "", error: true },
    { raw: null, error: true },
  ]);
});

it("refuses overlapping formula ownership instead of expanding or guessing", async () => {
  const bytes = workbook(
    '<row r="1"><c r="A1"><f t="array" ref="A1:A3">1</f><v>1</v></c></row><row r="2"><c r="A2"><f t="array" ref="A2:A3">2</f><v>2</v></c></row><row r="3"><c r="A3"><v>2</v></c></row>',
  );
  await expect(readCalculationTable(bytes, "xlsx", [input(3)])).rejects.toThrow(
    "重叠公式归属",
  );
});
it.each([
  "//host/x.xml",
  "https://host/x.xml",
  "../../../outside.xml",
  "\\host\\x.xml",
  "/C:/x.xml",
  "sheet.xml#anchor",
])("rejects non-package worksheet target %s", (target) => {
  expect(() => resolveWorkbookPart("xl/workbook.xml", target)).toThrow();
});
