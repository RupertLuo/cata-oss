import type {
  ItemResource,
  ThreadResource,
  TurnResource,
  TurnState,
} from "../../local-backend/contracts";
import {
  associateGeneratedImages,
  type TurnImagePresentation,
} from "./generated-image-presentation";

export type ConversationTimelineUserRow = {
  imagePresentation: TurnImagePresentation;
  isTurnInputMessage: boolean;
  item: ItemResource;
  key: string;
  kind: "user";
  turn: TurnResource;
};

export type ConversationTimelineSegmentRow = {
  agentItem?: ItemResource;
  hasProcessAfterAgent: boolean;
  imagePresentation: TurnImagePresentation;
  isLastSegment: boolean;
  key: string;
  kind: "segment";
  processItems: ItemResource[];
  segmentTurnState: TurnState;
  turn: TurnResource;
};

export type ConversationTimelineFooterRow = {
  errorItems: ItemResource[];
  imagePresentation: TurnImagePresentation;
  key: string;
  kind: "footer";
  turn: TurnResource;
};

export type ConversationTimelineRow =
  | ConversationTimelineUserRow
  | ConversationTimelineSegmentRow
  | ConversationTimelineFooterRow;

type ProjectedSegment = Omit<
  ConversationTimelineSegmentRow,
  | "imagePresentation"
  | "isLastSegment"
  | "key"
  | "kind"
  | "segmentTurnState"
  | "turn"
> & { keySourceId: string; processBeforeAgentCount: number };

type ProjectedBlock =
  | { kind: "user"; item: ItemResource }
  | ({ kind: "segment" } & ProjectedSegment);

export const MAX_PROCESS_ITEMS_PER_TIMELINE_ROW = 20;

export function buildConversationTimelineRows(
  turns: ThreadResource["turns"],
): ConversationTimelineRow[] {
  const usedKeys = new Set<string>();
  const occurrences = new Map<string, number>();
  return turns.flatMap(projectTurnRows).map((row) => {
    let occurrence = (occurrences.get(row.key) ?? 0) + 1;
    occurrences.set(row.key, occurrence);
    if (!usedKeys.has(row.key)) {
      usedKeys.add(row.key);
      return row;
    }
    let key = `${row.key}:occurrence-${occurrence}`;
    while (usedKeys.has(key)) {
      occurrence += 1;
      key = `${row.key}:occurrence-${occurrence}`;
    }
    usedKeys.add(key);
    return { ...row, key };
  });
}

function projectTurnRows(turn: TurnResource): ConversationTimelineRow[] {
  const imagePresentation = associateGeneratedImages(turn.items);
  const errorItems = turn.items.filter((item) => item.kind === "error");
  const visibleItems = turn.items.filter((item) => {
    if (item.kind === "error") return false;
    if (
      item.kind === "imageGeneration" &&
      imagePresentation.embeddedImageItemIds.has(item.id)
    )
      return false;
    if (
      item.kind === "imageView" &&
      imagePresentation.generatedImageViewItemIds.has(item.id)
    )
      return false;
    return true;
  });
  const rawIndexById = new Map(
    turn.items.map((item, index) => [item.id, index]),
  );
  const blocks: ProjectedBlock[] = [];
  let currentSegment: ProjectedSegment | undefined;
  const flushSegment = () => {
    if (!currentSegment) return;
    const segment = currentSegment;
    const associatedImageIds = segment.agentItem
      ? (imagePresentation.imagesByAgentItemId
          .get(segment.agentItem.id)
          ?.map((image) => image.id) ?? [])
      : [];
    const anchorId = [segment.keySourceId, ...associatedImageIds].reduce(
      (earliest, candidate) =>
        (rawIndexById.get(candidate) ?? Number.MAX_SAFE_INTEGER) <
        (rawIndexById.get(earliest) ?? Number.MAX_SAFE_INTEGER)
          ? candidate
          : earliest,
    );
    const beforeAgent = segment.processItems.slice(
      0,
      segment.processBeforeAgentCount,
    );
    const afterAgent = segment.processItems.slice(
      segment.processBeforeAgentCount,
    );
    if (segment.agentItem) {
      const beforeChunks = chunks(
        beforeAgent,
        MAX_PROCESS_ITEMS_PER_TIMELINE_ROW,
      );
      const attachedBefore = beforeChunks.pop() ?? [];
      for (const chunk of beforeChunks) pushProcessChunks(blocks, chunk);
      const availableAfterCapacity =
        MAX_PROCESS_ITEMS_PER_TIMELINE_ROW - attachedBefore.length;
      const attachedAfter = afterAgent.slice(0, availableAfterCapacity);
      blocks.push({
        kind: "segment",
        agentItem: segment.agentItem,
        hasProcessAfterAgent: afterAgent.length > 0,
        keySourceId:
          beforeAgent.length === 0
            ? anchorId
            : (attachedBefore[0]?.id ?? segment.agentItem.id),
        processBeforeAgentCount: attachedBefore.length,
        processItems: [...attachedBefore, ...attachedAfter],
      });
      for (const chunk of chunks(
        afterAgent.slice(availableAfterCapacity),
        MAX_PROCESS_ITEMS_PER_TIMELINE_ROW,
      ))
        pushProcessChunks(blocks, chunk);
    } else {
      pushProcessChunks(blocks, beforeAgent, anchorId);
    }
    currentSegment = undefined;
  };

  for (const item of visibleItems) {
    if (item.kind === "userMessage" || item.kind === "userInput") {
      flushSegment();
      blocks.push({ kind: "user", item });
      continue;
    }
    if (item.kind === "agentMessage") {
      if (currentSegment?.agentItem) {
        flushSegment();
        currentSegment = segmentFrom(item);
      } else if (currentSegment) {
        currentSegment.agentItem = item;
      } else {
        currentSegment = segmentFrom(item);
      }
      continue;
    }
    currentSegment ??= segmentFrom(item, false);
    currentSegment.processItems.push(item);
    if (currentSegment.agentItem) currentSegment.hasProcessAfterAgent = true;
    else currentSegment.processBeforeAgentCount += 1;
  }
  flushSegment();

  if (
    turn.state === "inProgress" &&
    !blocks.some((block) => block.kind === "segment")
  ) {
    blocks.push({
      kind: "segment",
      keySourceId: "pending",
      hasProcessAfterAgent: false,
      processBeforeAgentCount: 0,
      processItems: [],
    });
  }

  let lastSegmentIndex = -1;
  blocks.forEach((block, index) => {
    if (block.kind === "segment") lastSegmentIndex = index;
  });
  const firstUserItemId = turn.items.find(
    (item) => item.kind === "userMessage",
  )?.id;
  const rows: ConversationTimelineRow[] = blocks.map((block, index) => {
    if (block.kind === "user") {
      return {
        imagePresentation,
        isTurnInputMessage: block.item.id === firstUserItemId,
        item: block.item,
        key: `user:${turn.id}:${block.item.id}`,
        kind: "user",
        turn,
      };
    }
    const isLastSegment = index === lastSegmentIndex;
    return {
      agentItem: block.agentItem,
      hasProcessAfterAgent: block.hasProcessAfterAgent,
      imagePresentation,
      isLastSegment,
      key: `segment:${turn.id}:${block.keySourceId}`,
      kind: "segment",
      processItems: block.processItems,
      segmentTurnState:
        turn.state === "inProgress" &&
        (isLastSegment || segmentHasInProgressItem(block))
          ? "inProgress"
          : turn.state === "inProgress"
            ? "completed"
            : turn.state,
      turn,
    };
  });
  rows.push({
    errorItems,
    imagePresentation,
    key: `footer:${turn.id}`,
    kind: "footer",
    turn,
  });
  return rows;
}

function segmentFrom(item: ItemResource, agent = true): ProjectedSegment {
  return {
    agentItem: agent ? item : undefined,
    hasProcessAfterAgent: false,
    keySourceId: item.id,
    processBeforeAgentCount: 0,
    processItems: [],
  };
}

function pushProcessChunks(
  blocks: ProjectedBlock[],
  items: ItemResource[],
  fallbackKey?: string,
): void {
  for (const chunk of chunks(items, MAX_PROCESS_ITEMS_PER_TIMELINE_ROW)) {
    blocks.push({
      kind: "segment",
      hasProcessAfterAgent: false,
      keySourceId: chunk[0]?.id ?? fallbackKey ?? "pending",
      processBeforeAgentCount: chunk.length,
      processItems: chunk,
    });
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function segmentHasInProgressItem(segment: ProjectedSegment): boolean {
  const items = segment.agentItem
    ? [...segment.processItems, segment.agentItem]
    : segment.processItems;
  return items.some((item) => {
    const activityStatus = item.activityStatus?.toLowerCase();
    return (
      item.state === "streaming" ||
      activityStatus === "inprogress" ||
      activityStatus === "in_progress"
    );
  });
}
