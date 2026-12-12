// Pure table decoding. Production invokes this only inside the terminable calculation worker.
import { read, utils } from "xlsx";
import type { CalculationInput } from "./calculation-evidence";
import type {
  CalculationCells,
  CalculationCell,
} from "./calculation-evaluator";
import { verifyCalculationDelimitedBudget } from "./calculation-read-budget";
import {
  readSelectedWorkbook,
  type CalculationReadStats,
} from "./calculation-workbook-reader";
export type { CalculationReadStats } from "./calculation-workbook-reader";
type TableInput = Extract<CalculationInput, { kind: "table" }>;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

/** Reads original coordinates, independently of the 200-row visual preview. */
export async function readCalculationTable(
  bytes: Uint8Array,
  extension: string,
  inputs: TableInput[],
  signal?: AbortSignal,
  stats?: CalculationReadStats,
): Promise<CalculationCells> {
  const current = () => {
    if (signal?.aborted) throw new Error("计算来源读取已取消。");
  };
  current();
  if (bytes.byteLength > MAX_SOURCE_BYTES)
    throw new Error("来源文件超出计算读取预算。");
  if (!["csv", "tsv", "xlsx", "xlsm"].includes(extension))
    throw new Error("此来源格式暂不支持受限表格计算依据；可单独查看原文件。");
  const delimited = extension === "csv" || extension === "tsv";
  const maxRow = Math.max(
    ...inputs.flatMap((i) => i.ranges.map((r) => r.endRow)),
  );
  if (
    maxRow > 10000 ||
    inputs.some((i) => i.ranges.some((r) => r.endColumn > 256))
  )
    throw new Error(
      "计算范围超过当前第 10000 行或第 256 列的读取预算，未使用截断数据。",
    );
  const text = delimited
    ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    : undefined;
  if (text !== undefined)
    verifyCalculationDelimitedBudget(
      text,
      extension === "tsv" ? "\t" : ",",
      maxRow,
    );

  current();
  const projected =
    text === undefined
      ? await readSelectedWorkbook(
          bytes,
          inputs.flatMap((input) => input.ranges),
          signal,
          stats,
        )
      : undefined;
  const workbook =
    projected?.workbook ??
    read(text!, {
      type: "string",
      FS: extension === "tsv" ? "\t" : ",",
      raw: true,
      sheetRows: maxRow,
      cellFormula: false,
      cellHTML: false,
      cellText: false,
      sheetStubs: true,
    });
  const result: CalculationCells = {};
  for (const input of inputs) {
    const selected: CalculationCell[] = [];
    for (const range of input.ranges) {
      const name =
        range.sheet ??
        (workbook.SheetNames.length === 1 ? workbook.SheetNames[0] : undefined);
      if (!name || !workbook.SheetNames.includes(name))
        throw new Error("未指定唯一、存在的原始工作表。");
      const sheet = workbook.Sheets[name];
      const selection = projected?.selections.get(name);
      if (!selection && !sheet["!ref"])
        throw new Error("来源工作表为空，未找到声明范围。");
      const bounds = selection?.bounds ?? utils.decode_range(sheet["!ref"]!);
      if (
        range.startRow - 1 < bounds.s.r ||
        range.endRow - 1 > bounds.e.r ||
        range.startColumn - 1 < bounds.s.c ||
        range.endColumn - 1 > bounds.e.c
      )
        throw new Error("声明范围未被完整读取，未使用截断数据计算。");
      for (let row = range.startRow; row <= range.endRow; row++) {
        for (
          let column = range.startColumn;
          column <= range.endColumn;
          column++
        ) {
          const address = utils.encode_cell({ r: row - 1, c: column - 1 });
          const cell = sheet[address];
          const original = selection?.metadata.get(address);
          const raw =
            !cell || cell.t === "z" || cell.v === undefined || cell.v === null
              ? null
              : String(cell.v);
          if (raw !== null && raw.length > 2000)
            throw new Error("来源单元格文本超出计算展示预算。");
          selected.push({
            sheet: name,
            row,
            column,
            raw,
            formula: original?.formula,
            ...(original?.formulaKind
              ? {
                  formulaKind: original.formulaKind,
                  formulaSource: original.formulaSource,
                  formulaRange: original.formulaRange,
                }
              : {}),
            error:
              cell?.t === "e" ||
              (typeof cell?.v === "number" && !Number.isFinite(cell.v)) ||
              (!!original?.hasFormula && (!original.hasCache || raw === null)),
          });
        }
      }
    }
    result[input.id] = selected;
  }
  return result;
}
