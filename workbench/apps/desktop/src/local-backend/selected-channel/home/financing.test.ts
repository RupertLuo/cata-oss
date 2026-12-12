import { describe, expect, it } from "vitest";
import { decodeFinancingPage } from "./financing";
import { financingPage, financingRecord } from "../../../features/financing/financing.test-fixtures";
describe("financing response boundary", () => {
  it("normalizes the previous backend label during upgrades", () => {
    expect(decodeFinancingPage({ ...financingPage(), source: "Choice" }).source).toBe("Cata Private Markets");
    expect(() => decodeFinancingPage({ ...financingPage(), source: "unknown" })).toThrow();
  });
  it("preserves source amounts and identities, rejecting unsafe source links", () => {
    const result = decodeFinancingPage(financingPage([{ ...financingRecord, amount: "数亿元", sourceUrl: "javascript:alert(1)" }]));
    expect(result.items[0].sourceUrl).toBeNull();
    expect(result.items[0].amount).toBe("数亿元");
    expect(result.items[0].companyId).toBe(financingRecord.companyId);
  });
  it("rejects malformed and duplicate record identities, excessive pages and invalid cursors", () => {
    for (const value of [financingPage([{ ...financingRecord, id: "company-id" }]), financingPage([financingRecord, financingRecord]),
      { ...financingPage(), nextCursor: 42 }, { ...financingPage(), queriedAt: "not-a-date" }, { ...financingPage(), items: Array(31).fill(financingRecord) }]) {
      expect(() => decodeFinancingPage(value)).toThrow();
    }
  });
});
