import {
  parseEvidenceCalculation,
  type EvidenceCalculation,
} from "./calculation-evidence";

export interface CalculationCell {
  sheet: string;
  row: number;
  column: number;
  raw: string | null;
  formula?: string;
  formulaKind?: "shared" | "array";
  formulaSource?: string;
  formulaRange?: string;
  error?: boolean;
}
export type CalculationCells = Record<string, CalculationCell[]>;
interface Fraction {
  n: bigint;
  d: bigint;
}
type Value = Fraction | boolean;
const gcd = (a: bigint, b: bigint): bigint => {
  while (b) [a, b] = [b, a % b];
  return a < 0n ? -a : a;
};
function multiply(a: bigint, b: bigint): bigint {
  if (
    a.toString().replace("-", "").length +
      b.toString().replace("-", "").length -
      1 >
    4096
  )
    throw new Error("计算超出精度预算。");
  return a * b;
}
function fraction(n: bigint, d = 1n): Fraction {
  if (!d) throw new Error("分母为零，无法计算。");
  if (n.toString().length > 4096 || d.toString().length > 4096)
    throw new Error("计算超出精度预算。");
  const div = gcd(n, d);
  return { n: (n / div) * (d < 0n ? -1n : 1n), d: (d < 0n ? -d : d) / div };
}
function decimal(raw: string | null): Fraction {
  if (
    raw === null ||
    raw.length > 256 ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)
  )
    throw new Error("选定范围包含空白或非数值，未将其作为零或跳过。");
  const [mantissa, exponent = "0"] = raw.toLowerCase().split("e");
  const power = Number(exponent);
  if (!Number.isInteger(power) || Math.abs(power) > 128)
    throw new Error("原始数值超出精度预算。");
  const digits = (mantissa.split(".")[1]?.length ?? 0) - power;
  const n = BigInt(mantissa.replace(".", ""));
  return digits >= 0
    ? fraction(n, 10n ** BigInt(digits))
    : fraction(n * 10n ** BigInt(-digits));
}
const exact = (v: Value): string =>
  typeof v === "boolean"
    ? String(v)
    : v.d === 1n
      ? String(v.n)
      : `${v.n}/${v.d}`;
const add = (a: Fraction, b: Fraction) =>
  fraction(multiply(a.n, b.d) + multiply(b.n, a.d), multiply(a.d, b.d));
function display(
  v: Value,
  format: EvidenceCalculation["result"]["format"],
  digits = 2,
): string | boolean {
  if (typeof v === "boolean") return v;
  const places = format === "integer" ? 0 : digits;
  const scale = 10n ** BigInt(places);
  const numerator = multiply(
    multiply(v.n, format === "percent" ? 100n : 1n),
    scale,
  );
  const magnitude = numerator < 0n ? -numerator : numerator;
  // Half away from zero, applied only to display; comparisons use the original fraction.
  const rounded = magnitude / v.d + ((magnitude % v.d) * 2n >= v.d ? 1n : 0n);
  const text = String(rounded).padStart(places + 1, "0");
  return `${numerator < 0n && rounded !== 0n ? "-" : ""}${places ? `${text.slice(0, -places)}.${text.slice(-places)}` : text}${format === "percent" ? "%" : ""}`;
}

/** Caller supplies exact, fully loaded ranges from verified snapshots, never preview prefixes. */
export function evaluateEvidenceCalculation(
  calculation: EvidenceCalculation,
  cells: CalculationCells,
) {
  if (!parseEvidenceCalculation(calculation))
    throw new Error("计算证据格式无效。");
  const values = new Map<string, Value>();
  const inputs = calculation.inputs.map((input) => {
    let value: Fraction;
    if (input.kind === "extractedNumber") value = decimal(input.value);
    else {
      const selected = cells[input.id];
      const size = input.ranges.reduce(
        (n, r) =>
          n + (r.endRow - r.startRow + 1) * (r.endColumn - r.startColumn + 1),
        0,
      );
      if (
        !selected ||
        selected.length !== size ||
        selected.some((c) => c.error)
      )
        throw new Error("来源范围不完整或包含错误，无法核算。");
      const seen = new Set<string>();
      for (const c of selected) {
        if (
          !input.ranges.some(
            (r) =>
              (!r.sheet || r.sheet === c.sheet) &&
              c.row >= r.startRow &&
              c.row <= r.endRow &&
              c.column >= r.startColumn &&
              c.column <= r.endColumn,
          ) ||
          seen.has(`${c.sheet}\0${c.row}\0${c.column}`)
        )
          throw new Error("来源单元格与声明范围不一致。");
        seen.add(`${c.sheet}\0${c.row}\0${c.column}`);
      }
      value =
        input.reduce === "sum"
          ? selected.reduce((sum, c) => add(sum, decimal(c.raw)), fraction(0n))
          : fraction(
              BigInt(
                selected.filter((c) =>
                  input.reduce === "countEqual"
                    ? (c.raw ?? "") === input.equals
                    : c.raw !== null && c.raw !== "",
                ).length,
              ),
            );
    }
    values.set(input.id, value);
    return { id: input.id, exact: exact(value) };
  });
  const steps = calculation.steps.map((step) => {
    const args = step.args.map((id) => values.get(id)!);
    let value: Value;
    if (step.op === "all" || step.op === "any")
      value = step.op === "all" ? args.every(Boolean) : args.some(Boolean);
    else {
      const [a, b] = args as Fraction[];
      switch (step.op) {
        case "add":
          value = (args as Fraction[]).reduce(add, fraction(0n));
          break;
        case "multiply":
          value = (args as Fraction[]).reduce(
            (x, y) => fraction(multiply(x.n, y.n), multiply(x.d, y.d)),
            fraction(1n),
          );
          break;
        case "subtract":
          value = fraction(
            multiply(a.n, b.d) - multiply(b.n, a.d),
            multiply(a.d, b.d),
          );
          break;
        case "divide":
          value = fraction(multiply(a.n, b.d), multiply(a.d, b.n));
          break;
        default: {
          const left = multiply(a.n, b.d),
            right = multiply(b.n, a.d);
          value =
            step.op === "lt"
              ? left < right
              : step.op === "lte"
                ? left <= right
                : step.op === "gt"
                  ? left > right
                  : step.op === "gte"
                    ? left >= right
                    : left === right;
        }
      }
    }
    values.set(step.id, value);
    return {
      id: step.id,
      op: step.op,
      args: step.args.map((id) => ({ id, exact: exact(values.get(id)!) })),
      exact: exact(value),
    };
  });
  const result = values.get(calculation.result.ref)!;
  const actual = display(
    result,
    calculation.result.format,
    calculation.result.digits,
  );
  const checks = (calculation.checks ?? []).map((c) => ({
    ...c,
    actual: values.get(c.ref) as boolean,
    matches: values.get(c.ref) === c.expected,
  }));
  return {
    inputs,
    steps,
    exact: exact(result),
    actual,
    expected: calculation.result.expected,
    matches: actual === calculation.result.expected,
    checks,
    hasExtractedInputs: calculation.inputs.some(
      (i) => i.kind === "extractedNumber",
    ),
  };
}
