import { describe, expect, it } from "vitest";
import {
  parseEvidenceHref,
  parseEvidenceReference,
  type EvidenceReference,
} from "./evidence-reference";

const capturePrefix = "cata-evidence\n";
const utf8 = new TextEncoder();
const reference: EvidenceReference = {
  version: 1,
  title: "原始数据 🧮",
  source: {
    type: "artifact",
    path: "sources/数据.xlsx",
    digest: "a".repeat(64),
    table: { sheet: "原始表", row: 7, column: 3 },
  },
};

function atCaptureBytes(bytes: number): EvidenceReference {
  const value = {
    ...reference,
    quote: "据".repeat(2000),
    period: "🧮".repeat(1000),
    unit: "数".repeat(2000),
    currency: "",
  };
  const remaining =
    bytes - utf8.encode(capturePrefix + JSON.stringify(value)).byteLength;
  expect(remaining).toBeGreaterThanOrEqual(0);
  expect(remaining).toBeLessThanOrEqual(2000);
  value.currency = "x".repeat(remaining);
  return value;
}

describe("evidence reference UTF-8 capture budget", () => {
  it("accepts the exact native byte boundary with multiple legal Chinese and emoji fields", () => {
    const value = atCaptureBytes(16_384);
    const code = JSON.stringify(value);
    expect(utf8.encode(capturePrefix + code)).toHaveLength(16_384);
    expect(code.length).toBeLessThan(16_384);
    expect(parseEvidenceReference(code)).toEqual(value);
  });

  it("rejects one byte over the native budget although every field length is legal", () => {
    const value = atCaptureBytes(16_385);
    for (const field of [
      value.quote,
      value.period,
      value.unit,
      value.currency,
    ]) {
      expect(field!.length).toBeLessThanOrEqual(2000);
    }
    const code = JSON.stringify(value);
    expect(utf8.encode(capturePrefix + code)).toHaveLength(16_385);
    expect(code.length).toBeLessThan(16_384);
    expect(parseEvidenceReference(code)).toBeNull();
  });

  it("applies the decoded byte budget even when a Unicode href is short enough", () => {
    const code = JSON.stringify(atCaptureBytes(16_385));
    const href = `cata-evidence:${code}`;
    expect(href.length).toBeLessThan(16_384);
    expect(parseEvidenceHref(href)).toBeNull();
  });

  it("continues to accept ordinary percent-encoded Chinese and emoji references", () => {
    const value = { ...reference, quote: "已核对数据 🧮" };
    const href = `cata-evidence:${encodeURIComponent(JSON.stringify(value))}`;
    expect(parseEvidenceHref(href)).toEqual(value);
  });
});
