// Renderer-only projection. Authoritative rows and their bounded process chunks stay intact.
import type { ConversationTimelineRow } from "./conversation-timeline-view-model";
import type { ItemResource } from "../../local-backend/contracts";

export function completedTimelinePresentation(
  originalRows: ConversationTimelineRow[],
  expandedTurnIds: ReadonlySet<string>,
) {
  const turns = new Map<string, ConversationTimelineRow[]>();
  for (const row of originalRows) {
    const group = turns.get(row.turn.id) ?? [];
    group.push(row);
    turns.set(row.turn.id, group);
  }
  const finalReplyKeys = new Map<string, string>();
  const processCounts = new Map<string, number>();
  const firstProcessKeys = new Map<string, string>();
  for (const [turnId, group] of turns) {
    const finalReply = group.findLast(
      (row) =>
        row.kind === "segment" &&
        row.agentItem &&
        (row.agentItem.text?.trim() ||
          row.imagePresentation.imagesByAgentItemId.get(row.agentItem.id)
            ?.length),
    );
    if (finalReply) finalReplyKeys.set(turnId, finalReply.key);
    const turn = group[0].turn;
    const finalItemId =
      finalReply?.kind === "segment" ? finalReply.agentItem?.id : undefined;
    const finalItemIndex = turn.items.findLastIndex(
      (item) => item.id === finalItemId,
    );
    if (
      !finalReply ||
      turn.state !== "completed" ||
      turn.items.some(
        (item, index) =>
          // Native terminal errors remain visible. A successful final reply can
          // follow recovered tool failures or reconnects; those stay in the
          // expandable history instead of forcing the entire turn open.
          (item.kind === "error" && !item.willRetry) ||
          (index > finalItemIndex && failedItem(item)),
      )
    )
      continue;
    const processCount = group.reduce(
      (count, row) =>
        row.kind !== "segment"
          ? count
          : count +
            row.processItems.length +
            (row.agentItem && row.key !== finalReply.key ? 1 : 0),
      0,
    );
    if (processCount > 0) {
      processCounts.set(turnId, processCount);
      const firstProcess = group.find(
        (row) =>
          row.kind === "segment" &&
          (row.processItems.length > 0 ||
            (row.agentItem && row.key !== finalReply.key)),
      );
      if (firstProcess) firstProcessKeys.set(turnId, firstProcess.key);
    }
  }
  const rows = originalRows.filter(
    (row) =>
      row.kind !== "segment" ||
      !processCounts.has(row.turn.id) ||
      expandedTurnIds.has(row.turn.id) ||
      row.key === finalReplyKeys.get(row.turn.id),
  );
  return { rows, finalReplyKeys, processCounts, firstProcessKeys };
}

function failedItem(item: ItemResource): boolean {
  return (
    item.kind === "error" ||
    item.toolSuccess === false ||
    (item.exitCode !== undefined && item.exitCode !== 0) ||
    ["failed", "error", "interrupted"].includes(
      item.activityStatus?.toLowerCase() ?? "",
    ) ||
    Boolean(item.errorMessage)
  );
}
