import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, expect, it, vi } from "vitest";
import { loadCalculationEvidence } from "./calculation-sources";
import { evaluateEvidenceCalculation } from "./calculation-evaluator";
import type { EvidenceReference } from "./evidence-reference";
import {
  previewTargetFromPathLink,
  previewTargetKey,
} from "../preview/preview-format";
import { resolveEvidencePreview } from "./evidence-source";

const csv =
  "Channel,Day,New,Resolved,Met\nEmail,2026-09-07,001,39,36\nEmail,2026-09-08,002,37,34\nEmail,2026-09-09,003,45,41\n";
const digest = createHash("sha256").update(csv).digest("hex");
const source = {
  type: "artifact" as const,
  path: "materials/tickets.csv",
  digest,
};
function reference(): EvidenceReference {
  return {
    version: 1,
    title: "Email 三天合计达成率",
    source,
    calculation: {
      version: 1,
      inputs: [
        {
          id: "met",
          label: "达标工单",
          kind: "table",
          source,
          ranges: [{ startRow: 2, endRow: 4, startColumn: 5, endColumn: 5 }],
          reduce: "sum",
        },
        {
          id: "resolved",
          label: "已解决工单",
          kind: "table",
          source,
          ranges: [{ startRow: 2, endRow: 4, startColumn: 4, endColumn: 4 }],
          reduce: "sum",
        },
      ],
      steps: [{ id: "rate", op: "divide", args: ["met", "resolved"] }],
      result: { ref: "rate", format: "percent", digits: 1, expected: "91.7%" },
    },
  };
}
function host(content = csv) {
  vi.stubGlobal("crypto", webcrypto);
  const resolve = vi.fn(async () => ({
    path: "/synthetic/immutable/tickets.csv",
    digest,
    hasNewerVersion: false,
  }));
  const readFileBytes = vi.fn(async () => ({
    status: "ok",
    base64: Buffer.from(content).toString("base64"),
  }));
  vi.stubGlobal("catalystDesktop", { evidence: { resolve }, readFileBytes });
  return { resolve, readFileBytes };
}
afterEach(() => vi.unstubAllGlobals());

it("resolves once per file, verifies bytes and computes the actual original ranges", async () => {
  const ports = host();
  const value = await loadCalculationEvidence(reference(), "actual-task");
  expect(ports.resolve).toHaveBeenCalledExactlyOnceWith("actual-task", {
    version: 1,
    path: source.path,
    digest,
  });
  expect(ports.readFileBytes).toHaveBeenCalledExactlyOnceWith(
    "/synthetic/immutable/tickets.csv",
  );
  expect(value.evaluation).toMatchObject({
    exact: "111/121",
    actual: "91.7%",
    matches: true,
  });
  expect(value.cells.met.map((c) => [c.row, c.column, c.raw])).toEqual([
    [2, 5, "36"],
    [3, 5, "34"],
    [4, 5, "41"],
  ]);
});
it("rejects a changed snapshot before extracting cells", async () => {
  host(csv.replace(",41", ",99"));
  await expect(
    loadCalculationEvidence(reference(), "actual-task"),
  ).rejects.toThrow("SHA-256");
});
it("rejects mismatched resolver identity without reading any absolute path", async () => {
  const ports = host();
  ports.resolve.mockResolvedValue({
    path: "/different",
    digest: "b".repeat(64),
    hasNewerVersion: false,
  });
  await expect(
    loadCalculationEvidence(reference(), "actual-task"),
  ).rejects.toThrow("身份");
  expect(ports.readFileBytes).not.toHaveBeenCalled();
});
it("cancels a late resolved source when the requesting task is no longer current", async () => {
  const ports = host();
  let active = true;
  ports.resolve.mockImplementation(async () => {
    active = false;
    return { path: "/old", digest, hasNewerVersion: false };
  });
  await expect(
    loadCalculationEvidence(reference(), "actual-task", () => active),
  ).rejects.toThrow("会话");
  expect(ports.readFileBytes).not.toHaveBeenCalled();
});
it.each(["The target is 95 percent.", "\n  "])(
  "does not accept an extracted threshold without its actual nonempty source sentence: %s",
  async (quote) => {
    host();
    const ref = reference();
    ref.calculation!.inputs.push({
      id: "target",
      label: "提取目标",
      kind: "extractedNumber",
      source,
      quote,
      value: "0.95",
    });
    await expect(loadCalculationEvidence(ref, "actual-task")).rejects.toThrow(
      /原句/,
    );
  },
);
it("distinguishes matching extracted text from semantic verification", async () => {
  host();
  const ref = reference();
  ref.calculation!.inputs.push({
    id: "selected",
    label: "原句提取",
    kind: "extractedNumber",
    source,
    quote: "Channel,Day,New,Resolved,Met",
    value: "0.95",
  });
  const result = await loadCalculationEvidence(ref, "actual-task");
  expect(result.evaluation.hasExtractedInputs).toBe(true);
  // Matching a sentence does not establish the correctness of the extracted number.
  expect(result.evaluation).not.toHaveProperty("semanticallyVerified");
});
it("retains CSV dates, leading zeros and quoted text while reading complete ranges beyond row 200", async () => {
  const text =
    "date,id,note,value\n" +
    Array.from(
      { length: 220 },
      (_, i) => `2026-09-07,000${i},"comma, and ""quote""",${i + 1}`,
    ).join("\n");
  const input = {
    ...reference().calculation!.inputs[0],
    kind: "table" as const,
    reduce: "countNonEmpty" as const,
    ranges: [{ startRow: 201, endRow: 221, startColumn: 1, endColumn: 4 }],
  };
  const cells = (
    await readCalculationTable(new TextEncoder().encode(text), "csv", [input])
  ).met;
  expect(cells).toHaveLength(84);
  expect(cells.slice(0, 4).map((c) => c.raw)).toEqual([
    "2026-09-07",
    "000199",
    'comma, and "quote"',
    "200",
  ]);
  expect(cells.at(-1)?.raw).toBe("220");
});
it("refuses absent rows rather than using a truncated prefix", async () => {
  const input = reference().calculation!.inputs[0];
  if (input.kind !== "table") throw new Error();
  await expect(
    readCalculationTable(new TextEncoder().encode(csv), "csv", [
      {
        ...input,
        ranges: [{ startRow: 2, endRow: 6, startColumn: 5, endColumn: 5 }],
      },
    ]),
  ).rejects.toThrow("完整");
});
it("retains a real XLSX template's uncached formula and refuses to invent a numeric cache", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const bytes = new Uint8Array(
    readFileSync(
      resolve(
        process.cwd(),
        "src/features/preview/fixtures/financial-model.xlsx",
      ),
    ),
  );
  const inputs = [
    {
      id: "profit",
      label: "利润",
      kind: "table" as const,
      source: { ...source, path: "model.xlsx" },
      ranges: [
        {
          sheet: "Summary",
          startRow: 2,
          endRow: 2,
          startColumn: 2,
          endColumn: 2,
        },
      ],
      reduce: "sum" as const,
    },
  ];
  const cells = (await readCalculationTable(bytes, "xlsx", inputs)).profit;
  expect(cells[0]).toMatchObject({
    raw: null,
    formula: "=Calc!B2",
    error: true,
  });
  expect(() =>
    evaluateEvidenceCalculation(
      {
        version: 1,
        inputs,
        steps: [],
        result: { ref: "profit", format: "integer", expected: "0" },
      },
      { profit: cells },
    ),
  ).toThrow("不完整或包含错误");
});

it("rejects a repeated-square graph before BigInt size can grow without bound", () => {
  const calc = reference().calculation!;
  calc.inputs = [
    {
      id: "large",
      label: "大数",
      kind: "extractedNumber",
      source,
      quote: "source",
      value: "9".repeat(128),
    },
  ];
  calc.steps = Array.from({ length: 32 }, (_, i) => ({
    id: `power${i}`,
    op: "multiply" as const,
    args: [i ? `power${i - 1}` : "large", i ? `power${i - 1}` : "large"],
  }));
  calc.result = { ref: "power31", format: "integer", expected: "0" };
  expect(() => evaluateEvidenceCalculation(calc, {})).toThrow("精度预算");
});
it("creates a calculation tab only from an opaque host-resolved ticket and preserves ordinary source tabs", async () => {
  host();
  const ref = reference();
  const resolved = await resolveEvidencePreview(ref, "actual-task");
  const target = previewTargetFromPathLink(resolved.path);
  expect(target.calculation).toMatchObject({
    threadId: "actual-task",
    reference: ref,
  });
  expect(
    previewTargetFromPathLink(
      `/other${resolved.path.slice(resolved.path.indexOf("#"))}`,
    ).calculation,
  ).toBeUndefined();
  expect(
    previewTargetFromPathLink("/any.csv#cata-calculation=forged").calculation,
  ).toBeUndefined();
  expect(previewTargetKey(target)).not.toBe(
    previewTargetKey({ path: target.path, name: "tickets.csv" }),
  );
});

import { readCalculationTable } from "./calculation-table-reader";
vi.mock("./calculation-table-worker", () => ({
  readCalculationTableInWorker: (
    ...args: Parameters<typeof readCalculationTable>
  ) => readCalculationTable(...args),
}));
