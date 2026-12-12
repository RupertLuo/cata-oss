import type { RefCallback, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface VirtualListWindow {
  start: number;
  end: number;
  visibleStart: number;
  visibleEnd: number;
  before: number;
  after: number;
  total: number;
}

export function computeVirtualListWindow({
  heights,
  overscan,
  scrollTop,
  viewportHeight,
}: {
  heights: number[];
  overscan: number;
  scrollTop: number;
  viewportHeight: number;
}): VirtualListWindow {
  if (heights.length === 0) {
    return emptyWindow();
  }

  const offsets = [0];
  for (const height of heights) {
    offsets.push(offsets[offsets.length - 1] + Math.max(0, height));
  }
  const total = offsets[offsets.length - 1];
  const top = Math.max(0, scrollTop);
  const bottom = top + Math.max(0, viewportHeight);
  const first = heights.findIndex((_height, index) => offsets[index + 1] > top);
  const visibleStart = first < 0 ? heights.length - 1 : first;
  let visibleEnd = visibleStart;
  while (visibleEnd < heights.length && offsets[visibleEnd] < bottom) {
    visibleEnd += 1;
  }
  visibleEnd = Math.max(visibleStart + 1, visibleEnd);

  const margin = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, visibleStart - margin);
  const end = Math.min(heights.length, visibleEnd + margin);
  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    before: offsets[start],
    after: total - offsets[end],
    total,
  };
}

export function useMeasuredVirtualList({
  enabled,
  estimateSize,
  keys,
  listRef,
  overscan = 3,
  scrollRootRef,
}: {
  enabled: boolean;
  estimateSize: number;
  keys: string[];
  listRef: RefObject<HTMLElement | null>;
  overscan?: number;
  scrollRootRef: RefObject<HTMLElement | null>;
}): {
  itemRef(key: string): RefCallback<HTMLElement>;
  window: VirtualListWindow;
} {
  const heightsRef = useRef(new Map<string, number>());
  const nodesRef = useRef(new Map<string, HTMLElement>());
  const observersRef = useRef(new Map<string, ResizeObserver>());
  const callbacksRef = useRef(new Map<string, RefCallback<HTMLElement>>());
  const indexByKeyRef = useRef(new Map<string, number>());
  const attachRef = useRef<(key: string, node: HTMLElement | null) => void>(() => undefined);
  const [viewport, setViewport] = useState({ height: 0, scrollTop: 0 });
  const [, setMeasurementRevision] = useState(0);

  indexByKeyRef.current = new Map(keys.map((key, index) => [key, index]));
  const keySet = new Set(keys);
  for (const key of heightsRef.current.keys()) {
    if (!keySet.has(key)) heightsRef.current.delete(key);
  }
  const heights = keys.map((key) => heightsRef.current.get(key) ?? estimateSize);
  const measuredWindow = enabled && viewport.height > 0
    ? computeVirtualListWindow({
        heights,
        overscan,
        scrollTop: viewport.scrollTop,
        viewportHeight: viewport.height,
      })
    : fullWindow(heights);
  const virtualWindow = measuredWindow;
  const windowRef = useRef(virtualWindow);
  windowRef.current = virtualWindow;

  const syncViewport = useCallback(() => {
    const root = scrollRootRef.current;
    const list = listRef.current;
    if (!root || !list) return;
    const rootRect = root.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const listTop = listRect.top - rootRect.top + root.scrollTop;
    const next = {
      height: root.clientHeight,
      scrollTop: Math.max(0, root.scrollTop - listTop),
    };
    setViewport((current) => current.height === next.height && current.scrollTop === next.scrollTop
      ? current
      : next);
  }, [listRef, scrollRootRef]);

  // The scroll root can belong to a parent host node. Its ref is attached after
  // child layout effects, so subscribe once the entire commit has attached refs.
  useEffect(() => {
    if (!enabled) return;
    const root = scrollRootRef.current;
    const list = listRef.current;
    if (!root || !list) return;
    syncViewport();
    root.addEventListener("scroll", syncViewport, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(syncViewport);
    resizeObserver?.observe(root);
    resizeObserver?.observe(list);
    return () => {
      root.removeEventListener("scroll", syncViewport);
      resizeObserver?.disconnect();
    };
  }, [enabled, keys.length, listRef, scrollRootRef, syncViewport]);

  useLayoutEffect(() => () => {
    observersRef.current.forEach((observer) => observer.disconnect());
    observersRef.current.clear();
    nodesRef.current.clear();
  }, []);

  attachRef.current = (key, node) => {
    observersRef.current.get(key)?.disconnect();
    observersRef.current.delete(key);
    nodesRef.current.delete(key);
    if (!node || !enabled) return;
    nodesRef.current.set(key, node);

    const measure = () => {
      const index = indexByKeyRef.current.get(key);
      if (index === undefined) return;
      const measured = node.getBoundingClientRect().height || node.offsetHeight;
      if (!Number.isFinite(measured) || measured <= 0) return;
      const previous = heightsRef.current.get(key) ?? estimateSize;
      const delta = measured - previous;
      if (Math.abs(delta) < 0.5) return;
      heightsRef.current.set(key, measured);
      const root = scrollRootRef.current;
      if (root && index < windowRef.current.visibleStart) {
        root.scrollTop += delta;
      }
      setMeasurementRevision((revision) => revision + 1);
      syncViewport();
    };

    queueMicrotask(measure);
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      observersRef.current.set(key, observer);
    }
  };

  const itemRef = useCallback((key: string): RefCallback<HTMLElement> => {
    const existing = callbacksRef.current.get(key);
    if (existing) return existing;
    const callback: RefCallback<HTMLElement> = (node) => attachRef.current(key, node);
    callbacksRef.current.set(key, callback);
    if (callbacksRef.current.size > Math.max(256, keys.length * 2)) {
      for (const candidate of callbacksRef.current.keys()) {
        if (!indexByKeyRef.current.has(candidate)) callbacksRef.current.delete(candidate);
      }
    }
    return callback;
  }, [keys.length]);

  return { itemRef, window: virtualWindow };
}

function emptyWindow(): VirtualListWindow {
  return {
    start: 0,
    end: 0,
    visibleStart: 0,
    visibleEnd: 0,
    before: 0,
    after: 0,
    total: 0,
  };
}

function fullWindow(heights: number[]): VirtualListWindow {
  const total = heights.reduce((sum, height) => sum + Math.max(0, height), 0);
  return {
    start: 0,
    end: heights.length,
    visibleStart: 0,
    visibleEnd: heights.length,
    before: 0,
    after: 0,
    total,
  };
}
