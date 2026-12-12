/**
 * Core wire/consumer regression: model JSON -> strict evidence parser -> exact
 * calculation trace. Fixtures are synthetic cells owned by this file; no host,
 * files, model, account or renderer is started. Run when the calculation wire,
 * parser or evaluator changes: vitest run src/features/evidence/calculation-evidence-contract.test.ts
 * Does not prove snapshot authorization, PDF extraction semantics or real UI.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  parseEvidenceCalculation,
  type CalculationInput,
  type CalculationRange,
  type EvidenceCalculation,
} from "./calculation-evidence";
import {
  evaluateEvidenceCalculation,
  type CalculationCell,
  type CalculationCells,
} from "./calculation-evaluator";
import { parseEvidenceHref, parseEvidenceReference } from "./evidence-reference";

// Consume the producer's public contract, not copies of its limit constants.
const { CALCULATION_EVIDENCE_CONTRACT: contract } = createRequire(import.meta.url)(
  "../../../electron/calculation-evidence-contract.mjs",
) as { CALCULATION_EVIDENCE_CONTRACT: {
  limits: { inputs: number; steps: number; rangesPerInput: number; referencedCells: number; checks: number };
} };

const source = { type: "artifact" as const, path: "inputs/observations.csv", digest: "a".repeat(64) };
const legacy = { version: 1, title: "Completion rate", source };
const range = (startRow = 2, endRow = startRow, startColumn = 1, endColumn = startColumn): CalculationRange =>
  ({ startRow, endRow, startColumn, endColumn });
function table(id: string, ranges = [range()], reduce: "sum" | "countNonEmpty" | "countEqual" = "sum"): Extract<CalculationInput, { kind: "table" }> {
  return { id, label: id, kind: "table", source: { ...source }, ranges, reduce };
}
function extracted(id = "target", value = "0.8"): Extract<CalculationInput, { kind: "extractedNumber" }> {
  return { id, label: "Target extracted from policy", kind: "extractedNumber", source: { type: "artifact", path: "policy.pdf", digest: "b".repeat(64), page: 2 }, quote: `The target is ${value}.`, value };
}
function wire(inputs: CalculationInput[] = [table("values")]): EvidenceCalculation {
  return { version: 1, inputs, steps: [], result: { ref: inputs[0].id, format: "integer", expected: "3" } };
}
function fromUserJson(calculation: unknown): EvidenceCalculation {
  const parsed = parseEvidenceReference(JSON.stringify({ ...legacy, calculation }));
  expect(parsed?.calculation).toBeDefined();
  return parsed!.calculation!;
}
function rejected(calculation: unknown) {
  expect(parseEvidenceCalculation(calculation)).toBeNull();
  // A malformed calculation must not silently become a successful file-only link.
  expect(parseEvidenceReference(JSON.stringify({ ...legacy, calculation }))).toBeNull();
}
function cells(raw: Array<string | null>, startRow = 2, column = 1, sheet = "Data"): CalculationCell[] {
  return raw.map((value, index) => ({ sheet, row: startRow + index, column, raw: value }));
}
function ratio() {
  const calculation = wire([table("numerator", [range(2, 3, 1)]), table("denominator", [range(2, 3, 2)])]);
  calculation.steps = [{ id: "rate", op: "divide", args: ["numerator", "denominator"] }];
  calculation.result = { ref: "rate", format: "percent", digits: 1, expected: "83.3%" };
  const inputCells: CalculationCells = { numerator: cells(["1", "9"]), denominator: cells(["2", "10"], 2, 2) };
  return { calculation, inputCells };
}

describe("calculation wire boundaries", () => {
  it("keeps old v1 source links intact while carrying valid optional calculations", () => {
    const old = JSON.stringify(legacy);
    expect(parseEvidenceReference(old)).toEqual(legacy);
    expect(parseEvidenceHref(`cata-evidence:${encodeURIComponent(old)}`)).toEqual(legacy);
    expect(fromUserJson(ratio().calculation)).toEqual(ratio().calculation);
    rejected(null);
    rejected({ ...wire(), version: 2 });
    rejected({ ...wire(), execute: "fetch('/private')" });
  });

  it.each([
    { id: "one", op: "add", args: ["values", "later"] },
    { id: "one", op: "add", args: ["values", "one"] },
    { id: "one", op: "add", args: ["values", "missing"] },
  ])("rejects unresolved, forward or self dependencies: $args", (step) => {
    rejected({ ...wire(), steps: [step, { id: "later", op: "add", args: ["values", "one"] }] });
  });

  it("rejects duplicate IDs across inputs and steps, and number/boolean misuse", () => {
    rejected(wire([table("same"), table("same")]));
    rejected({ ...wire(), steps: [{ id: "values", op: "add", args: ["values", "values"] }] });
    rejected({ ...wire(), steps: [{ id: "check", op: "all", args: ["values"] }] });
    rejected({ ...wire(), steps: [{ id: "check", op: "eq", args: ["values", "values"] }, { id: "total", op: "add", args: ["check", "values"] }] });
    rejected({ ...wire(), result: { ref: "missing", format: "integer", expected: "3" } });
  });

  it("distinguishes valid disjoint source ranges from overlap, including shared edges", () => {
    expect(fromUserJson(wire([table("values", [range(2, 3), range(4, 5)])]))).toBeDefined();
    rejected(wire([table("values", [range(2, 3), range(3, 4)])]));
    rejected(wire([table("values", [range(2), range(2)])]));
    rejected(wire([table("values", [{ ...range(2), sheet: "Data" }, range(2)])]));
    expect(fromUserJson(wire([table("values", [{ ...range(2), sheet: "One" }, { ...range(2), sheet: "Two" }])]))).toBeDefined();
  });

  it.each([
    range(0), range(1.5), range(3, 2), range(1, 1, 3, 2),
    range(1048577), range(1, 1, 16385), { ...range(), sheet: "" },
  ])("rejects invalid original-file coordinates %j", (invalid) => {
    rejected(wire([table("values", [invalid])]));
  });

  it("accepts the last actual spreadsheet coordinate, not an arbitrary preview limit", () => {
    expect(fromUserJson(wire([table("values", [range(1048576, 1048576, 16384)])]))).toBeDefined();
  });

  it("applies the advertised total cell budget across inputs and each input's range budget", () => {
    const max = contract.limits.referencedCells;
    expect(fromUserJson(wire([table("values", [range(1, max)])]))).toBeDefined();
    rejected(wire([table("values", [range(1, max)]), table("extra", [range(1)])]));
    const ranges = Array.from({ length: contract.limits.rangesPerInput }, (_, index) => range(index * 2 + 1));
    expect(fromUserJson(wire([table("values", ranges)]))).toBeDefined();
    rejected(wire([table("values", [...ranges, range(100)])]));
  });

  it("applies producer input, step and check limits to actual dependency graphs", () => {
    const inputs = Array.from({ length: contract.limits.inputs }, (_, index) => table(`n${index}`));
    expect(fromUserJson(wire(inputs))).toBeDefined();
    rejected(wire([...inputs, table("extra")]));
    const bounded = wire();
    bounded.steps = Array.from({ length: contract.limits.steps }, (_, index) => ({ id: `s${index}`, op: "add", args: [index ? `s${index - 1}` : "values", "values"] }));
    bounded.result.ref = `s${bounded.steps.length - 1}`;
    expect(fromUserJson(bounded)).toBeDefined();
    rejected({ ...bounded, steps: [...bounded.steps, { id: "extra", op: "add", args: [bounded.result.ref, "values"] }] });
    const checked = wire();
    checked.steps = [{ id: "same", op: "eq", args: ["values", "values"] }];
    checked.checks = Array.from({ length: contract.limits.checks }, (_, i) => ({ ref: "same", label: `Check ${i}`, expected: true }));
    expect(fromUserJson(checked)).toBeDefined();
    rejected({ ...checked, checks: [...checked.checks, { ref: "same", label: "Extra", expected: true }] });
  });

  it.each(["/absolute.csv", "../secret.csv", "a/../b.csv", "a//b.csv", "a\\b.csv", "file:secret", "https://example.org/x.csv", "a\0b.csv"])("rejects an input source outside the relative artifact contract: %s", (path) => {
    rejected(wire([{ ...table("values"), source: { ...source, path } }]));
  });

  it("rejects invalid digests, web operands and page locators on table operands", () => {
    rejected(wire([{ ...table("values"), source: { ...source, digest: "A".repeat(64) } }]));
    rejected({ ...wire(), inputs: [{ ...table("values"), source: { type: "web", url: "https://example.org" } }] });
    rejected(wire([{ ...table("values"), source: { ...source, page: 2 } }]));
    rejected(wire([{ ...extracted(), source: { ...extracted().source, page: 0 } }]));
  });

  it.each(["NaN", "Infinity", "+1", "01", ".5", "1.", "1e2", "1,000", "95%", " 0.95", ""])("rejects noncanonical model-extracted decimals: %s", (value) => {
    rejected(wire([extracted("target", value)]));
  });

  it("enforces the canonical decimal and ID length boundaries", () => {
    expect(fromUserJson(wire([extracted("x".repeat(32), "1".repeat(128))]))).toBeDefined();
    rejected(wire([extracted("x".repeat(33), "1")]));
    rejected(wire([extracted("target", "1".repeat(129))]));
  });

  it("rejects invalid result types and precision without hiding a valid but incorrect claim", () => {
    rejected({ ...wire(), result: { ref: "values", format: "html", expected: "3" } });
    rejected({ ...wire(), result: { ref: "values", format: "integer", expected: 3 } });
    rejected({ ...wire(), result: { ref: "values", format: "decimal", digits: 13, expected: "3" } });
    rejected({ ...wire(), steps: [{ id: "same", op: "eq", args: ["values", "values"] }], result: { ref: "same", format: "boolean", expected: "true" } });
    const { calculation, inputCells } = ratio();
    for (const expected of ["83.3", "0.833333", "83.30%", "incorrect claim"]) {
      const result = evaluateEvidenceCalculation(fromUserJson({ ...calculation, result: { ...calculation.result, expected } }), inputCells);
      expect(result).toMatchObject({ actual: "83.3%", expected, matches: false });
    }
  });
});

describe("independent calculation oracles from complete source cells", () => {
  it("exposes the numerator and denominator trace and computes a ratio of sums, not the mean of rates", () => {
    const { calculation, inputCells } = ratio();
    // (1+9)/(2+10) = 5/6; mean(1/2,9/10) would incorrectly be 7/10.
    const result = evaluateEvidenceCalculation(fromUserJson(calculation), inputCells);
    expect(result).toMatchObject({ exact: "5/6", actual: "83.3%", matches: true, hasExtractedInputs: false });
    expect(result.inputs).toEqual([{ id: "numerator", exact: "10" }, { id: "denominator", exact: "12" }]);
    expect(result.steps).toEqual([{ id: "rate", op: "divide", args: [{ id: "numerator", exact: "10" }, { id: "denominator", exact: "12" }], exact: "5/6" }]);
    const withoutDigits = { ...calculation, result: { ref: "rate", format: "percent" as const, expected: "83.33%" } };
    expect(evaluateEvidenceCalculation(fromUserJson(withoutDigits), inputCells)).toMatchObject({ actual: "83.33%", matches: true });
  });

  it("compares an unrounded result against a separately sourced policy extraction", () => {
    const calculation = wire([table("actual"), extracted("target", "0.95")]);
    calculation.steps = [{ id: "meets", op: "gte", args: ["actual", "target"] }];
    calculation.result = { ref: "actual", format: "percent", digits: 1, expected: "95.0%" };
    calculation.checks = [{ ref: "meets", label: "At least the extracted target", expected: false }];
    const result = evaluateEvidenceCalculation(fromUserJson(calculation), { actual: cells(["0.9496"]) });
    // 1187/1250 < 19/20 even though both display as 95.0% at one place.
    expect(result).toMatchObject({ exact: "1187/1250", actual: "95.0%", matches: true, hasExtractedInputs: true, checks: [{ actual: false, matches: true }] });
    // hasExtractedInputs explicitly preserves the interpretation boundary; this
    // evaluator does not verify the source quote or justify its policy scope.
    expect(result.inputs).toContainEqual({ id: "target", exact: "19/20" });
  });

  it("distinguishes every-period and any-period claims from a combined rate", () => {
    const calculation = wire([table("a", [range(2, 2, 1)]), table("b", [range(2, 2, 2)]), table("c", [range(2, 2, 3)]), table("d", [range(2, 2, 4)]), extracted()]);
    calculation.steps = [
      { id: "first", op: "divide", args: ["a", "b"] },
      { id: "second", op: "divide", args: ["c", "d"] },
      { id: "firstMeets", op: "gte", args: ["first", "target"] },
      { id: "secondMeets", op: "gte", args: ["second", "target"] },
      { id: "every", op: "all", args: ["firstMeets", "secondMeets"] },
      { id: "some", op: "any", args: ["firstMeets", "secondMeets"] },
    ];
    calculation.result = { ref: "every", format: "boolean", expected: false };
    calculation.checks = [{ ref: "some", label: "Some period meets target", expected: true }];
    expect(evaluateEvidenceCalculation(fromUserJson(calculation), { a: cells(["1"], 2, 1), b: cells(["2"], 2, 2), c: cells(["9"], 2, 3), d: cells(["10"], 2, 4) })).toMatchObject({ actual: false, matches: true, checks: [{ actual: true, matches: true }] });
  });

  it("preserves signs, zero and decimal arithmetic, with rounding only at display", () => {
    expect(evaluateEvidenceCalculation(fromUserJson(wire([table("values", [range(2, 4)])])), { values: cells(["5", "-2", "0"]) })).toMatchObject({ exact: "3", actual: "3", matches: true });
    const calculation = wire([table("first", [range(2, 2, 1)]), table("second", [range(2, 2, 2)])]);
    calculation.steps = [{ id: "difference", op: "subtract", args: ["first", "second"] }];
    calculation.result = { ref: "difference", format: "decimal", digits: 2, expected: "-1.01" };
    expect(evaluateEvidenceCalculation(fromUserJson(calculation), { first: cells(["0"], 2, 1), second: cells(["1.005"], 2, 2) })).toMatchObject({ exact: "-201/200", actual: "-1.01", matches: true });
  });

  it("counts exact source text without trimming whitespace or confusing empty cells with zero", () => {
    const selected = cells(["open", "closed", "open", "", null, " open", "0"]);
    const input = table("values", [range(2, 8)], "countEqual");
    input.equals = "open";
    expect(evaluateEvidenceCalculation(fromUserJson({ ...wire([input]), result: { ref: "values", format: "integer", expected: "2" } }), { values: selected })).toMatchObject({ actual: "2", matches: true });
    expect(evaluateEvidenceCalculation(fromUserJson({ ...wire([table("values", [range(2, 8)], "countNonEmpty")]), result: { ref: "values", format: "integer", expected: "5" } }), { values: selected })).toMatchObject({ actual: "5", matches: true });
  });

  it.each([null, "", " 2", "1,000", "50%", "#N/A", "NaN"])("does not silently coerce a sum input to zero or skip it: %j", (raw) => {
    expect(() => evaluateEvidenceCalculation(fromUserJson(wire()), { values: cells([raw]) })).toThrow();
  });

  it("rejects missing, duplicate, wrong-coordinate and error-marked source cells", () => {
    const parsed = fromUserJson(wire([table("values", [range(2, 3)])]));
    for (const selected of [cells(["1"]), [cells(["1"])[0], cells(["2"])[0]], cells(["1", "2"], 3), [cells(["1"])[0], { ...cells(["2"], 3)[0], error: true }]]) {
      expect(() => evaluateEvidenceCalculation(parsed, { values: selected })).toThrow();
    }
    expect(() => evaluateEvidenceCalculation(parsed, {})).toThrow();
  });

  it("rejects a zero denominator and a formula lacking a cached value", () => {
    const { calculation, inputCells } = ratio();
    expect(() => evaluateEvidenceCalculation(fromUserJson(calculation), { ...inputCells, denominator: cells(["0", "0"], 2, 2) })).toThrow();
    expect(() => evaluateEvidenceCalculation(fromUserJson(wire()), { values: [{ ...cells([null])[0], formula: "=A1/A2" }] })).toThrow();
  });
});
