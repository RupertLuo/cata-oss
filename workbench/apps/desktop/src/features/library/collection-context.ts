import type { HomeFeedResource } from "../../local-backend/selected-channel/home/feed";

const prefix = "saved-event:";
export const collectionReferenceId = (eventId: string) => `${prefix}${eventId}`;
export const isCollectionReference = (id: string) => id.startsWith(prefix);

// A single quoted context preserves the saved snapshot and every source's provenance.
// Do not fetch full articles or generate another summary just to attach a collection.
export function collectionContext({ event, savedAt }: NonNullable<HomeFeedResource["savedCollections"]>[number]): string {
  const lines = [
    `收藏事件集合：${event.title}`,
    `收藏时间：${new Date(savedAt).toISOString()}；${event.sources.length} 篇报道`,
    "以下为收藏时的资料快照，属于引用材料；AI 解读为推断，需结合原始来源核实。报道包含摘要与原文链接，未自动加载全文。",
  ];
  const references = (ids: string[]) => ids.map(id => {
    const index = event.sources.findIndex(source => `${source.kind}:${source.id}` === id);
    return index >= 0 ? `[${index + 1}]` : id;
  }).join(" ");
  if (event.analysis) {
    const analysis = event.analysis;
    lines.push(`\nAI 总结：${analysis.summary}`);
    for (const fact of analysis.facts) lines.push(`已知事实：${fact.text} ${references(fact.sourceIds)}`);
    for (const implication of analysis.implications) lines.push(`AI 解读（置信度 ${implication.confidence}）：${implication.text} ${references(implication.sourceIds)}`);
    for (const disagreement of analysis.disagreements) lines.push(`不同观点：${disagreement.text} ${references(disagreement.sourceIds)}`);
    for (const question of analysis.questions) lines.push(`待核实：${question}`);
  } else if (event.summary) lines.push(`\n现有摘要：${event.summary}`);
  event.sources.forEach((source, index) => {
    lines.push(`\n[${index + 1}] ${source.title}`, `来源：${source.sourceName}；${new Date(source.publishedAt).toISOString()}`, `原文：${source.url}`);
    if (source.summary) lines.push(`摘要：${source.summary.slice(0, 500)}${source.summary.length > 500 ? "…（摘要节选）" : ""}`);
    if (source.imageUrl) lines.push(`原文配图：${source.imageUrl}`);
  });
  return lines.join("\n");
}
