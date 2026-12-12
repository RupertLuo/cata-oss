// @vitest-environment node
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  verifyCalculationWorkbookBudget,
  verifyCalculationDelimitedBudget,
} from "./calculation-read-budget";
import { readCalculationTable } from "./calculation-table-reader";

function zip(
  data: string,
  {
    declared,
    flags = 0,
    method = 8,
    name = "xl/worksheets/sheet1.xml",
  }: { declared?: number; flags?: number; method?: number; name?: string } = {},
) {
  const raw = Buffer.from(data),
    compressed = method === 8 ? deflateRawSync(raw) : raw,
    fileName = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(declared ?? raw.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(declared ?? raw.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(local.length + fileName.length + compressed.length, 16);
  return new Uint8Array(
    Buffer.concat([local, fileName, compressed, central, fileName, end]),
  );
}
it("checks a real template package and actual deflate streams before synchronous XLSX decoding", async () => {
  await expect(
    verifyCalculationWorkbookBudget(
      readFileSync(
        resolve(
          process.cwd(),
          "src/features/preview/fixtures/financial-model.xlsx",
        ),
      ),
    ),
  ).resolves.toBeUndefined();
  await expect(
    verifyCalculationWorkbookBudget(
      zip('<worksheet><c r="A1"><v>12</v></c></worksheet>'),
    ),
  ).resolves.toBeUndefined();
});
it("refuses known entry expansion above 8 MiB before decompression", async () => {
  await expect(
    verifyCalculationWorkbookBudget(
      zip("small", { declared: 8 * 1024 * 1024 + 1 }),
    ),
  ).rejects.toThrow("解析预算");
});
it("cancels an in-flight decompression instead of continuing to decode a closed tab", async () => {
  const controller = new AbortController();
  const pending = verifyCalculationWorkbookBudget(
    zip("x".repeat(1024 * 1024)),
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toThrow("取消");
});
it("cancels actual streamed expansion when the central directory falsely declares tiny output", async () => {
  const compressed = zip("x".repeat(1024 * 1024), { declared: 16 });
  expect(compressed.length).toBeLessThan(2048);
  await expect(verifyCalculationWorkbookBudget(compressed)).rejects.toThrow(
    "解析预算",
  );
});
it.each([1, 8, 64])(
  "rejects unsupported ZIP flags %i instead of guessing layouts",
  async (flags) => {
    await expect(
      verifyCalculationWorkbookBudget(zip("data", { flags })),
    ).rejects.toThrow("解析预算");
  },
);
it("rejects ZIP64 sentinel sizes and truncated directories", async () => {
  await expect(
    verifyCalculationWorkbookBudget(zip("data", { declared: 0xffffffff })),
  ).rejects.toThrow("解析预算");
  const data = zip("data");
  await expect(
    verifyCalculationWorkbookBudget(data.subarray(0, data.length - 2)),
  ).rejects.toThrow("解析预算");
});
it.each([0, 8])(
  "limits actual XML cell density with compression method %i",
  async (method) => {
    await expect(
      verifyCalculationWorkbookBudget(
        zip("<worksheet>" + '<c r="A1"/>'.repeat(100001) + "</worksheet>", {
          method,
        }),
      ),
    ).rejects.toThrow("解析预算");
  },
);
it("rejects excessive CSV density but keeps quoted commas and multiline fields", () => {
  expect(() =>
    verifyCalculationDelimitedBudget('a,"x,y\nz",c\n1,2,3', ",", 3),
  ).not.toThrow();
  expect(() =>
    verifyCalculationDelimitedBudget(
      Array.from({ length: 257 }, () => "v").join(","),
      ",",
      1,
    ),
  ).toThrow("256");
});
it("rejects CSV quoting and sep directives that would give the reader different field boundaries", () => {
  expect(() =>
    verifyCalculationDelimitedBudget('a"' + ",v".repeat(300) + 'z"', ",", 1),
  ).toThrow("不规范");
  expect(() =>
    verifyCalculationDelimitedBudget("sep=;\n" + "v;".repeat(300), ",", 2),
  ).toThrow("sep=");
});
it("counts self-closing empty XML cells toward the parsed cell budget", async () => {
  await expect(
    verifyCalculationWorkbookBudget(
      zip("<worksheet>" + "<c/>".repeat(100001) + "</worksheet>"),
    ),
  ).rejects.toThrow("解析预算");
});
it("refuses huge coordinates and legacy binary XLS without parsing or changing ordinary previews", async () => {
  const input = {
    id: "v",
    label: "原值",
    kind: "table" as const,
    source: {
      type: "artifact" as const,
      path: "input.xlsx",
      digest: "a".repeat(64),
    },
    ranges: [
      { startRow: 1000000, endRow: 1000000, startColumn: 1, endColumn: 1 },
    ],
    reduce: "sum" as const,
  };
  await expect(
    readCalculationTable(new Uint8Array(), "xlsx", [input]),
  ).rejects.toThrow("10000");
  await expect(
    readCalculationTable(new Uint8Array(), "xls", [input]),
  ).rejects.toThrow("暂不支持");
});
