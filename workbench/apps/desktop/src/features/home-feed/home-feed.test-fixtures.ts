// Synthetic UI-only fixture. Never included in the production feed.
import type { FeedEvent } from "./feed-model";

export function sampleEvent(): FeedEvent {
  return {
    id: "sample-chip", category: "半导体", title: "从算力投入到实际交付：芯片产业链的新一轮观察", summary: null,
    heat: 94, score: 86, reason: "与你关注的半导体、算力基础设施相关",
    sources: [
      { id: "sample-1", kind: "rss", sourceName: "产业观察（样例）", title: "算力建设投入与供应链交付进展", url: "https://example.org/industry", summary: "用于验证长标题与多源阅读体验的模拟材料。", publishedAt: Date.now() - 1800000 },
      { id: "sample-2", kind: "wechat", sourceName: "研究笔记（样例）", title: "从订单到收入：观察交付节奏的三个维度", url: "https://example.org/research", summary: null, publishedAt: Date.now() - 3600000 },
    ],
    analysis: {
      title: "从算力投入到实际交付：芯片产业链的新一轮观察", category: "半导体",
      sourceIds: ["rss:sample-1", "wechat:sample-2"], importance: 88,
      summary: "两份材料共同关注算力建设，但分别聚焦新增投入和交付节奏。需要把计划、订单与实际收入分开观察。",
      facts: [
        { text: "第一份材料讨论新增建设计划，并未提供完成交付的数据。", sourceIds: ["rss:sample-1"] },
        { text: "第二份材料把交付进度作为观察重点，强调时间口径的差异。", sourceIds: ["wechat:sample-2"] },
      ],
      implications: [{ text: "需求变化可能沿产业链逐步传导，但订单增长不等于当期收入增长。后续应结合交付、回款和库存变化交叉验证。", sourceIds: ["rss:sample-1", "wechat:sample-2"], confidence: "medium" }],
      disagreements: [{ text: "两份材料对时间窗口的关注不同，当前证据不足以确定统一的兑现节奏。", sourceIds: ["rss:sample-1", "wechat:sample-2"] }],
      questions: ["建设计划是否形成了可验证的订单？", "交付周期、回款与库存是否发生变化？"], tags: ["半导体", "算力"],
    },
  };
}
