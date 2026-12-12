// Explicit, bounded calculation evidence. No expression strings are executable.
export interface CalculationSource {
  type: "artifact";
  path: string;
  digest: string;
  page?: number;
}
export interface CalculationRange {
  sheet?: string;
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
}
export type CalculationInput =
  | {
      id: string;
      label: string;
      kind: "table";
      source: CalculationSource;
      ranges: CalculationRange[];
      reduce: "sum" | "countNonEmpty" | "countEqual";
      equals?: string;
    }
  | {
      id: string;
      label: string;
      kind: "extractedNumber";
      source: CalculationSource;
      quote: string;
      value: string;
    };
export type CalculationOperation =
  | "add"
  | "subtract"
  | "multiply"
  | "divide"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "eq"
  | "all"
  | "any";
export interface EvidenceCalculation {
  version: 1;
  inputs: CalculationInput[];
  steps: { id: string; op: CalculationOperation; args: string[] }[];
  result: {
    ref: string;
    format: "decimal" | "percent" | "integer" | "boolean";
    digits?: number;
    expected: string | boolean;
  };
  checks?: { ref: string; label: string; expected: boolean }[];
  formula?: string;
}

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;
const integer = (v: unknown, max: number): v is number =>
  Number.isInteger(v) && Number(v) >= 1 && Number(v) <= max;
export const isCalculationDecimal = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 128 &&
  /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v);

function source(v: unknown, pageAllowed: boolean): v is CalculationSource {
  return (
    object(v) &&
    keys(v, ["type", "path", "digest", ...(pageAllowed ? ["page"] : [])]) &&
    v.type === "artifact" &&
    text(v.path, 512) &&
    !/[\\:\0]/.test(v.path) &&
    !v.path.split("/").some((p) => !p || p === "." || p === "..") &&
    typeof v.digest === "string" &&
    /^[a-f0-9]{64}$/.test(v.digest) &&
    (v.page === undefined || integer(v.page, 100000))
  );
}

/** Strict subtree validation: malformed new evidence cannot fall back to a file-only success. */
export function parseEvidenceCalculation(
  value: unknown,
): EvidenceCalculation | null {
  if (
    !object(value) ||
    !keys(value, [
      "version",
      "inputs",
      "steps",
      "result",
      "checks",
      "formula",
    ]) ||
    value.version !== 1 ||
    !Array.isArray(value.inputs) ||
    value.inputs.length < 1 ||
    value.inputs.length > 16 ||
    !Array.isArray(value.steps) ||
    value.steps.length > 32 ||
    (value.formula !== undefined &&
      (typeof value.formula !== "string" || value.formula.length > 2000))
  )
    return null;
  const ids = new Map<string, "number" | "boolean">();
  let cells = 0;
  const id = (v: unknown): v is string =>
    typeof v === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(v) &&
    !ids.has(v);
  for (const input of value.inputs) {
    if (!object(input) || !id(input.id) || !text(input.label, 200)) return null;
    if (input.kind === "table") {
      if (
        !keys(input, [
          "id",
          "label",
          "kind",
          "source",
          "ranges",
          "reduce",
          "equals",
        ]) ||
        !source(input.source, false) ||
        !Array.isArray(input.ranges) ||
        input.ranges.length < 1 ||
        input.ranges.length > 8 ||
        !["sum", "countNonEmpty", "countEqual"].includes(
          String(input.reduce),
        ) ||
        (input.reduce === "countEqual"
          ? typeof input.equals !== "string" || input.equals.length > 2000
          : input.equals !== undefined)
      )
        return null;
      const previous: CalculationRange[] = [];
      for (const range of input.ranges) {
        if (
          !object(range) ||
          !keys(range, [
            "sheet",
            "startRow",
            "endRow",
            "startColumn",
            "endColumn",
          ]) ||
          (range.sheet !== undefined && !text(range.sheet, 128)) ||
          !integer(range.startRow, 1048576) ||
          !integer(range.endRow, 1048576) ||
          range.endRow < range.startRow ||
          !integer(range.startColumn, 16384) ||
          !integer(range.endColumn, 16384) ||
          range.endColumn < range.startColumn
        )
          return null;
        const r = range as unknown as CalculationRange;
        // Omitted sheet means the sole sheet; ambiguous mixed declarations fail closed at loading.
        if (
          previous.some(
            (p) =>
              (p.sheet === r.sheet || !p.sheet || !r.sheet) &&
              p.startRow <= r.endRow &&
              p.endRow >= r.startRow &&
              p.startColumn <= r.endColumn &&
              p.endColumn >= r.startColumn,
          )
        )
          return null;
        previous.push(r);
        cells +=
          (r.endRow - r.startRow + 1) * (r.endColumn - r.startColumn + 1);
        if (cells > 4096) return null;
      }
    } else if (input.kind === "extractedNumber") {
      if (
        !keys(input, ["id", "label", "kind", "source", "quote", "value"]) ||
        !source(input.source, true) ||
        !text(input.quote, 2000) ||
        !isCalculationDecimal(input.value)
      )
        return null;
    } else return null;
    ids.set(input.id, "number");
  }
  for (const step of value.steps) {
    if (
      !object(step) ||
      !keys(step, ["id", "op", "args"]) ||
      !id(step.id) ||
      !Array.isArray(step.args)
    )
      return null;
    const logical = step.op === "all" || step.op === "any";
    const arithmetic = ["add", "subtract", "multiply", "divide"].includes(
      String(step.op),
    );
    const comparison = ["lt", "lte", "gt", "gte", "eq"].includes(
      String(step.op),
    );
    if (
      (!logical && !arithmetic && !comparison) ||
      step.args.length < (logical ? 1 : 2) ||
      step.args.length >
        (logical || step.op === "add" || step.op === "multiply" ? 32 : 2) ||
      !step.args.every(
        (arg) =>
          typeof arg === "string" &&
          ids.get(arg) === (logical ? "boolean" : "number"),
      )
    )
      return null;
    ids.set(step.id, arithmetic ? "number" : "boolean");
  }
  const result = value.result;
  if (
    !object(result) ||
    !keys(result, ["ref", "format", "digits", "expected"]) ||
    typeof result.ref !== "string" ||
    !["decimal", "percent", "integer", "boolean"].includes(
      String(result.format),
    ) ||
    ids.get(result.ref) !==
      (result.format === "boolean" ? "boolean" : "number") ||
    (result.format === "boolean"
      ? typeof result.expected !== "boolean"
      : !text(result.expected, 200)) ||
    (result.digits !== undefined &&
      (!Number.isInteger(result.digits) ||
        Number(result.digits) < 0 ||
        Number(result.digits) > 12))
  )
    return null;
  if (
    value.checks !== undefined &&
    (!Array.isArray(value.checks) ||
      value.checks.length > 8 ||
      !value.checks.every(
        (c) =>
          object(c) &&
          keys(c, ["ref", "label", "expected"]) &&
          typeof c.ref === "string" &&
          ids.get(c.ref) === "boolean" &&
          text(c.label, 200) &&
          typeof c.expected === "boolean",
      ))
  )
    return null;
  return value as unknown as EvidenceCalculation;
}
