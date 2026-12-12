import type { FinancingPage, FinancingRecord } from "../../local-backend/selected-channel/home/financing";
export const financingRecord: FinancingRecord = {
  id: "a".repeat(64), companyId: "11111111-1111-1111-1111-111111111111", company: "示例半导体",
  description: "面向数据中心的高性能互联芯片研发与交付", date: "2026-09-20", industry: "半导体",
  round: "B轮", amount: "300000000", currency: "人民币", province: "上海市", investors: "示例产业基金、示例创投",
  sourceTitle: "示例公司完成新一轮融资", sourceUrl: "https://example.test/financing",
};
export const financingPage = (items = [financingRecord], nextCursor: string | null = null): FinancingPage => ({
  items, nextCursor, queriedAt: "2026-09-21T01:00:00Z", source: "Cata Private Markets", dateBasis: "finDate",
});
