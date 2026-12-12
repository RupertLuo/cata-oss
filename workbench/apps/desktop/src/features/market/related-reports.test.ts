import { describe, expect, it } from "vitest";
import { relatedReports, reportResearchContext } from "./related-reports";
import { sampleReport } from "./market-report.test-fixtures";

describe("related report evidence", () => {
  const symbol = { code: "00700.HK", name: "腾讯控股" };
  it("normalizes Hong Kong codes, rejects conflicting securities, and falls back only without a usable code", () => {
    const exact = sampleReport({ tsCode: "0700.HK", title: "年度业绩点评" });
    const wrong = sampleReport({
      id: "wrong",
      tsCode: "00700.SZ",
      title: "腾讯控股供应商观察",
    });
    const missing = sampleReport({
      id: "missing",
      tsCode: null,
      securityName: null,
    });
    const unrelated = sampleReport({
      id: "unrelated",
      tsCode: null,
      title: "互联网行业展望",
      securityName: null,
    });
    expect(
      relatedReports([missing, wrong, exact, unrelated, exact], symbol),
    ).toEqual([exact, missing]);
    expect(
      relatedReports([sampleReport({ tsCode: "700" })], symbol),
    ).toHaveLength(1);
  });
  it("orders equal matches by publication date and carries metadata without inventing report contents", () => {
    const older = sampleReport({ id: "older", reportDate: "2026-08-01" });
    const newer = sampleReport();
    expect(relatedReports([older, newer], symbol)).toEqual([newer, older]);
    const prompt = reportResearchContext([newer]);
    expect(prompt).toContain(newer.title);
    expect(prompt).toContain("示例证券");
    expect(prompt).toContain("尚未读取 PDF 正文");
    expect(prompt).toContain("不能根据标题编造摘要");
    expect(reportResearchContext([])).toBe("");
  });
});
