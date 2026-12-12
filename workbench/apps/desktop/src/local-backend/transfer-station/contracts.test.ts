import { describe, expect, it } from "vitest";

import {
  decodeDraftInsert,
  decodeTransferStationSnapshot,
} from "./contracts";

describe("Transfer Station contracts", () => {
  it("strictly decodes snapshots without resolved content", () => {
    expect(decodeTransferStationSnapshot({
      items: [{
        id: "transfer_1",
        sourceKind: "brokerReport",
        title: "行业研报",
        status: "failed",
        error: { code: "broker_report_unavailable", message: "失败", retryable: true },
        createdAt: 1,
        updatedAt: 2,
      }],
    }).items[0]).toMatchObject({
      sourceKind: "brokerReport",
      status: "failed",
    });
    expect(() => decodeTransferStationSnapshot({
      items: [{
        id: "transfer_1",
        sourceKind: "brokerReport",
        title: "行业研报",
        status: "ready",
        error: null,
        createdAt: 1,
        updatedAt: 2,
        resolvedValue: "/tmp/report.pdf",
      }],
    })).toThrow();
  });

  it("accepts only tagged quote and absolute attachment inserts", () => {
    expect(decodeDraftInsert({
      kind: "quote",
      title: "文章",
      text: "来源：公众号\n链接：https://example.com",
    })).toMatchObject({ kind: "quote" });
    expect(decodeDraftInsert({
      kind: "attachment",
      path: "/tmp/report.pdf",
    })).toEqual({ kind: "attachment", path: "/tmp/report.pdf" });
    expect(() => decodeDraftInsert({ kind: "attachment", path: "report.pdf" })).toThrow();
    expect(() => decodeDraftInsert({ kind: "unknown" })).toThrow();
  });
});


it("accepts library membership fields but rejects invisible or partial membership records", () => {
  const item = { id: "library-1", sourceKind: "file", title: "报告.pdf", status: "ready", error: null, createdAt: 1, updatedAt: 2, sourceKey: "file:/report.pdf", inReadlist: false, favoritedAt: 3 };
  expect(decodeTransferStationSnapshot({ items: [item] }).items[0]).toMatchObject({ inReadlist: false, favoritedAt: 3 });
  expect(() => decodeTransferStationSnapshot({ items: [{ ...item, favoritedAt: null }] })).toThrow();
  const { sourceKey, ...partial } = item;
  expect(() => decodeTransferStationSnapshot({ items: [partial] })).toThrow();
});
