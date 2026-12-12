// Core consumer regression: bounded JSON, source integrity and batch identity.
// Hand-owned payloads; does not prove model output quality or Backend execution.
// Run: vitest run src/local-backend/selected-channel/home/feed-analysis.test.ts
import { describe, expect, it } from "vitest";
import { decodeAnalysisBatch } from "./feed-analysis";

function batch() {
  return { schemaVersion: 1, batchId: "batch-1", events: [{
    title: "两家媒体跟踪同一事件", category: "半导体", summary: "已披露产能计划，实际投产时间仍需核对。",
    sourceIds: ["rss:1", "wechat:2"], importance: 80,
    facts: [{ text: "计划已公开", sourceIds: ["rss:1"] }],
    implications: [{ text: "供给可能增加", sourceIds: ["rss:1", "wechat:2"], confidence: "medium" }],
    disagreements: [{ text: "两篇文章对投产时间的描述不同", sourceIds: ["rss:1", "wechat:2"] }],
    questions: ["最终投产时间？"], tags: ["芯片"],
  }] };
}
describe("structured feed analysis", () => {
  it("preserves facts, interpretation and evidence as separate renderable fields", () => {
    expect(decodeAnalysisBatch(batch(), "batch-1", ["rss:1", "wechat:2"]).events[0])
      .toMatchObject({ importance: 80, implications: [{ confidence: "medium" }] });
  });
  it("rejects stale batches, hallucinated references, duplicate clusters and missing coverage", () => {
    expect(() => decodeAnalysisBatch(batch(), "different-batch", ["rss:1", "wechat:2"])).toThrow();
    const unknown = batch(); unknown.events[0].facts[0].sourceIds = ["rss:made-up"];
    expect(() => decodeAnalysisBatch(unknown, "batch-1", ["rss:1", "wechat:2"])).toThrow();
    const duplicate = batch(); duplicate.events.push(duplicate.events[0]);
    expect(() => decodeAnalysisBatch(duplicate, "batch-1", ["rss:1", "wechat:2"])).toThrow();
    expect(() => decodeAnalysisBatch(batch(), "batch-1", ["rss:1", "wechat:2", "rss:3"])).toThrow();
  });
  it("rejects out-of-range scores, oversized text, unknown fields and cross-event evidence", () => {
    const invalid = batch(); invalid.events[0].importance = 101;
    expect(() => decodeAnalysisBatch(invalid, "batch-1", ["rss:1", "wechat:2"])).toThrow();
    const oversized = batch(); oversized.events[0].summary = "文".repeat(1201);
    expect(() => decodeAnalysisBatch(oversized, "batch-1", ["rss:1", "wechat:2"])).toThrow();
    expect(() => decodeAnalysisBatch({ ...batch(), html: "<script/>" }, "batch-1", ["rss:1", "wechat:2"])).toThrow();
    const crossed = batch(); crossed.events[0].sourceIds = ["rss:1"];
    crossed.events.push({ ...batch().events[0], sourceIds: ["wechat:2"] });
    expect(() => decodeAnalysisBatch(crossed, "batch-1", ["rss:1", "wechat:2"])).toThrow();
  });
});
