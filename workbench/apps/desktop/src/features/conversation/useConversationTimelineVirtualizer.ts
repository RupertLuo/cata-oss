// Boundary: owns main-chat virtualization geometry, measurement, and scroll anchoring.

import { measureElement, useVirtualizer } from "@tanstack/react-virtual";
import type { MutableRefObject, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import type { ConversationTimelineRow } from "./conversation-timeline-view-model";
import {
  CONVERSATION_BOTTOM_THRESHOLD_PX,
  type ConversationVirtualScrollController,
} from "./useConversationScroll";

const CONVERSATION_ROW_OVERSCAN = 4;
const DEFAULT_CONVERSATION_VIEWPORT_HEIGHT = 600;
const DEFAULT_CONVERSATION_VIEWPORT_WIDTH = 800;
const CONVERSATION_PADDING_START = 20;
const CONVERSATION_PADDING_END = 56;

function estimateConversationRowHeight(row: ConversationTimelineRow | undefined): number {
  if (row?.kind === "user") return 120;
  if (row?.kind === "footer") return 96;
  return 240;
}

function initialConversationRowOffset(
  rows: ConversationTimelineRow[],
  viewport: HTMLDivElement | null,
  paddingEnd: number,
): number {
  if (viewport && viewport.scrollTop > 0) return viewport.scrollTop;
  const estimatedTotal = rows.reduce(
    (height, row) => height + estimateConversationRowHeight(row),
    CONVERSATION_PADDING_START + paddingEnd,
  );
  const viewportHeight = viewport?.clientHeight || DEFAULT_CONVERSATION_VIEWPORT_HEIGHT;
  return Math.max(0, estimatedTotal - viewportHeight);
}

function bootstrapConversationRowWindow(
  rows: ConversationTimelineRow[],
  viewport: HTMLDivElement | null,
  paddingEnd: number,
): Array<{ end: number; index: number; key: string; start: number }> {
  if (rows.length === 0) return [];
  const offsets = [CONVERSATION_PADDING_START];
  for (const row of rows) {
    offsets.push(offsets[offsets.length - 1] + estimateConversationRowHeight(row));
  }
  const scrollOffset = initialConversationRowOffset(rows, viewport, paddingEnd);
  const viewportHeight = viewport?.clientHeight || DEFAULT_CONVERSATION_VIEWPORT_HEIGHT;
  const visibleStart = Math.max(0, rows.findIndex(
    (_, index) => offsets[index + 1] > scrollOffset,
  ));
  let visibleEnd = visibleStart;
  while (visibleEnd < rows.length && offsets[visibleEnd] < scrollOffset + viewportHeight) {
    visibleEnd += 1;
  }
  const start = Math.max(0, visibleStart - CONVERSATION_ROW_OVERSCAN);
  const end = Math.min(rows.length, visibleEnd + CONVERSATION_ROW_OVERSCAN);
  return rows.slice(start, end).map((row, offset) => {
    const index = start + offset;
    return {
      end: offsets[index + 1],
      index,
      key: row.key,
      start: offsets[index],
    };
  });
}

export function useConversationTimelineVirtualizer({
  enabled,
  rows,
  trailingContent = false,
  virtualScrollControllerRef,
  viewportRef,
}: {
  enabled: boolean;
  rows: ConversationTimelineRow[];
  trailingContent?: boolean;
  virtualScrollControllerRef?: MutableRefObject<ConversationVirtualScrollController | null>;
  viewportRef?: RefObject<HTMLDivElement | null>;
}) {
  const virtualContentRef = useRef<HTMLDivElement | null>(null);
  const followVirtualResizeRef = useRef(true);
  const paddingEnd = trailingContent ? 8 : CONVERSATION_PADDING_END;
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    anchorTo: "end",
    count: rows.length,
    // Keep row positions owned by the adapter, including after a hidden viewport resumes.
    // React clearing a temporary top style would invalidate the adapter's DOM position cache.
    directDomUpdates: true,
    directDomUpdatesMode: "position",
    enabled,
    estimateSize: (index) => estimateConversationRowHeight(rows[index]),
    followOnAppend: followVirtualResizeRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    getScrollElement: () => viewportRef?.current ?? null,
    initialOffset: () => initialConversationRowOffset(rows, viewportRef?.current ?? null, paddingEnd),
    initialRect: {
      height: viewportRef?.current?.clientHeight || DEFAULT_CONVERSATION_VIEWPORT_HEIGHT,
      width: viewportRef?.current?.clientWidth || DEFAULT_CONVERSATION_VIEWPORT_WIDTH,
    },
    measureElement: (element, entry, instance) => {
      // Hidden rows report zero too. Keep the adapter's last measurement so its
      // own end anchoring does not collapse and then regrow the whole timeline.
      if (instance.scrollElement?.clientHeight === 0) {
        const index = instance.indexFromElement(element);
        return instance.itemSizeCache.get(instance.options.getItemKey(index))
          ?? instance.options.estimateSize(index);
      }
      return measureElement(element, entry, instance);
    },
    overscan: CONVERSATION_ROW_OVERSCAN,
    paddingEnd,
    paddingStart: CONVERSATION_PADDING_START,
    scrollEndThreshold: CONVERSATION_BOTTOM_THRESHOLD_PX,
    useAnimationFrameWithResizeObserver: true,
    // Row measurements run from React ref/layout work. Let React schedule the update instead of
    // asking the adapter to call flushSync from inside that lifecycle (which React rejects).
    useFlushSync: false,
  });
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item,
    delta,
    instance,
  ) => {
    const offset = (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
    if (!instance.itemSizeCache.has(item.key)) {
      // A newly mounted long reply can already span the viewport. Its estimated
      // bottom is not a reader anchor: compensating the whole growth would move
      // the visible HTML/text out of view. Only correct rows actually above it.
      return item.end + delta <= offset;
    }
    return item.end <= offset && instance.scrollDirection !== "backward";
  };
  const setVirtualContentRef = useCallback((node: HTMLDivElement | null) => {
    virtualContentRef.current = node;
    rowVirtualizer.containerRef(node);
  }, [rowVirtualizer]);
  // A hidden viewport reports zero scroll dimensions, which looks like the end of the list.
  // Preserve the reader's last visible intent across hidden renders and content updates.
  const wasAtVirtualEndDuringRender = enabled && (viewportRef?.current?.clientHeight ?? 0) > 0
    ? rowVirtualizer.isAtEnd(CONVERSATION_BOTTOM_THRESHOLD_PX)
    : null;

  useLayoutEffect(() => {
    if (wasAtVirtualEndDuringRender !== null) {
      followVirtualResizeRef.current = wasAtVirtualEndDuringRender;
    }
  });

  useEffect(() => {
    const viewport = viewportRef?.current;
    if (!viewport || !enabled) return;
    const updateFollowState = () => {
      if (viewport.clientHeight === 0) return;
      followVirtualResizeRef.current = rowVirtualizer.isAtEnd(
        CONVERSATION_BOTTOM_THRESHOLD_PX,
      );
    };
    viewport.addEventListener("scroll", updateFollowState, { passive: true });
    return () => viewport.removeEventListener("scroll", updateFollowState);
  }, [enabled, rowVirtualizer, viewportRef]);

  useEffect(() => {
    const content = virtualContentRef.current;
    if (!content || !enabled || typeof ResizeObserver === "undefined") return;
    let previousHeight = content.getBoundingClientRect().height;
    const observer = new ResizeObserver(([entry]) => {
      if ((viewportRef?.current?.clientHeight ?? 0) === 0) return;
      const nextHeight = entry?.borderBoxSize?.[0]?.blockSize
        ?? entry?.contentRect.height
        ?? content.getBoundingClientRect().height;
      if (nextHeight === previousHeight) return;
      previousHeight = nextHeight;
      if (followVirtualResizeRef.current) {
        rowVirtualizer.scrollToEnd({ behavior: "auto" });
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [enabled, rowVirtualizer, viewportRef]);

  useLayoutEffect(() => {
    if (!virtualScrollControllerRef || !enabled) return;
    const controller: ConversationVirtualScrollController = {
      scrollToBottom: (behavior) => rowVirtualizer.scrollToEnd({ behavior }),
      scrollToOffset: (offset) => rowVirtualizer.scrollToOffset(offset, { behavior: "auto" }),
    };
    virtualScrollControllerRef.current = controller;
    return () => {
      if (virtualScrollControllerRef.current === controller) {
        virtualScrollControllerRef.current = null;
      }
    };
  }, [enabled, rowVirtualizer, virtualScrollControllerRef]);

  const measuredVirtualRows = rowVirtualizer.getVirtualItems();
  const bootstrapping = measuredVirtualRows.length === 0;
  const scrollToIndex = useCallback<typeof rowVirtualizer.scrollToIndex>((index, options) => {
    // Explicit history/process navigation changes the reader's intent immediately,
    // before the resized virtual content can trigger the end-follow observer.
    followVirtualResizeRef.current = false;
    rowVirtualizer.scrollToIndex(index, options);
  }, [rowVirtualizer]);
  return {
    containerRef: setVirtualContentRef,
    measureElement: rowVirtualizer.measureElement,
    scrollToIndex,
    virtualRows: bootstrapping
      ? bootstrapConversationRowWindow(rows, viewportRef?.current ?? null, paddingEnd)
      : measuredVirtualRows,
  };
}
