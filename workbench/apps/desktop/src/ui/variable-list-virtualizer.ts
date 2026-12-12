import type { RefCallback, RefObject } from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

export interface VariableListWindowInput {
  heights: number[];
  overscan: number;
  scrollTop: number;
  viewportHeight: number;
}

export interface VariableListWindow {
  start: number;
  end: number;
  visibleStart: number;
  visibleEnd: number;
  top: number;
  bottom: number;
  total: number;
}

export function computeVariableListWindow({
  heights,
  overscan,
  scrollTop,
  viewportHeight,
}: VariableListWindowInput): VariableListWindow {
  if (heights.length === 0) return emptyWindow();
  return computeWindowFromOffsets({
    offsets: heightOffsets(heights),
    overscan,
    scrollTop,
    viewportHeight,
  });
}

function computeWindowFromOffsets({
  offsets,
  overscan,
  scrollTop,
  viewportHeight,
}: Omit<VariableListWindowInput, "heights"> & { offsets: number[] }): VariableListWindow {
  const itemCount = offsets.length - 1;
  if (itemCount <= 0) return emptyWindow();
  const total = offsets[offsets.length - 1];
  const normalizedTop = Math.max(0, scrollTop);
  const normalizedBottom = normalizedTop + Math.max(0, viewportHeight);
  const visibleStart = Math.min(itemCount - 1, upperBound(offsets, normalizedTop) - 1);
  let visibleEnd = Math.min(itemCount, lowerBound(offsets, normalizedBottom));
  visibleEnd = Math.max(visibleStart + 1, visibleEnd);
  const boundedOverscan = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, visibleStart - boundedOverscan);
  const end = Math.min(itemCount, visibleEnd + boundedOverscan);
  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    top: offsets[start],
    bottom: total - offsets[end],
    total,
  };
}

function emptyWindow(): VariableListWindow {
  return {
    start: 0,
    end: 0,
    visibleStart: 0,
    visibleEnd: 0,
    top: 0,
    bottom: 0,
    total: 0,
  };
}

function heightOffsets(heights: number[]): number[] {
  const offsets = [0];
  for (const height of heights) {
    offsets.push(offsets[offsets.length - 1] + Math.max(0, height));
  }
  return offsets;
}

function lowerBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function variableListMeasurementScrollAdjustment({
  delta,
  index,
  pinnedToEnd,
  visibleStart,
}: {
  delta: number;
  index: number;
  pinnedToEnd: boolean;
  visibleStart: number;
}): number {
  return pinnedToEnd || index < visibleStart ? delta : 0;
}

interface ViewportSnapshot {
  height: number;
  scrollTop: number;
}

function readViewport(viewport: HTMLDivElement | null): ViewportSnapshot {
  return {
    height: viewport?.clientHeight ?? 0,
    scrollTop: viewport?.scrollTop ?? 0,
  };
}

function lastWindow(heights: number[], overscan: number): VariableListWindow {
  if (heights.length === 0) return emptyWindow();
  const end = heights.length;
  const start = Math.max(0, end - Math.max(1, overscan + 1));
  const top = heights.slice(0, start).reduce((sum, height) => sum + height, 0);
  const total = heights.reduce((sum, height) => sum + height, 0);
  return {
    start,
    end,
    visibleStart: end - 1,
    visibleEnd: end,
    top,
    bottom: 0,
    total,
  };
}

export interface VariableListVirtualizer {
  enabled: boolean;
  window: VariableListWindow;
  itemRef(itemKey: string): RefCallback<HTMLDivElement>;
  scrollToItem(itemKey: string): boolean;
}

export function useVariableListVirtualizer({
  enabled,
  estimatedHeight = DEFAULT_VARIABLE_ITEM_HEIGHT,
  itemKeys,
  namespace,
  overscan = VARIABLE_LIST_OVERSCAN,
  pinnedToEnd,
  viewportRef,
}: {
  enabled: boolean;
  estimatedHeight?: number;
  itemKeys: string[];
  namespace?: string;
  overscan?: number;
  pinnedToEnd: boolean;
  viewportRef?: RefObject<HTMLDivElement | null>;
}): VariableListVirtualizer {
  const heightsRef = useRef(new Map<string, number>());
  const observersRef = useRef(new Map<string, ResizeObserver>());
  const refCallbacksRef = useRef(new Map<string, RefCallback<HTMLDivElement>>());
  const indexByKeyRef = useRef(new Map<string, number>());
  const attachNodeRef = useRef<(key: string, node: HTMLDivElement | null) => void>(() => undefined);
  const [revision, setRevision] = useState(0);
  const [viewport, setViewport] = useState<ViewportSnapshot>(() =>
    readViewport(viewportRef?.current ?? null));

  const keys = useMemo(
    () => itemKeys.map((itemKey) => `${namespace ?? "list"}:${itemKey}`),
    [itemKeys, namespace],
  );
  indexByKeyRef.current = new Map(keys.map((key, index) => [key, index]));
  const heights = useMemo(
    () => keys.map((key) => heightsRef.current.get(key) ?? estimatedHeight),
    [estimatedHeight, keys, revision],
  );
  const offsets = useMemo(() => heightOffsets(heights), [heights]);
  const virtualWindow = !enabled
    ? {
        start: 0,
        end: heights.length,
        visibleStart: 0,
        visibleEnd: heights.length,
        top: 0,
        bottom: 0,
        total: heights.reduce((sum, height) => sum + height, 0),
      }
    : viewport.height > 0
      ? computeWindowFromOffsets({
          offsets,
          overscan,
          scrollTop: viewport.scrollTop,
          viewportHeight: viewport.height,
        })
      : lastWindow(heights, overscan);
  const windowRef = useRef(virtualWindow);
  const pinnedRef = useRef(pinnedToEnd);
  windowRef.current = virtualWindow;
  pinnedRef.current = pinnedToEnd;

  useLayoutEffect(() => {
    const retained = new Set(keys);
    heightsRef.current.forEach((_height, key) => {
      if (!retained.has(key)) heightsRef.current.delete(key);
    });
    refCallbacksRef.current.forEach((_callback, key) => {
      if (!retained.has(key)) refCallbacksRef.current.delete(key);
    });
  }, [keys]);

  const syncViewport = useCallback(() => {
    const next = readViewport(viewportRef?.current ?? null);
    setViewport((current) => current.height === next.height && current.scrollTop === next.scrollTop
      ? current
      : next);
  }, [viewportRef]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const element = viewportRef?.current;
    if (!element) return;
    syncViewport();
    element.addEventListener("scroll", syncViewport, { passive: true });
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(syncViewport);
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", syncViewport);
      observer?.disconnect();
    };
  }, [enabled, itemKeys.length, namespace, syncViewport, viewportRef]);

  useLayoutEffect(() => () => {
    observersRef.current.forEach((observer) => observer.disconnect());
    observersRef.current.clear();
  }, []);

  attachNodeRef.current = (key, node) => {
    observersRef.current.get(key)?.disconnect();
    observersRef.current.delete(key);
    if (!node || !enabled) return;
    const measure = () => {
      const index = indexByKeyRef.current.get(key);
      if (index === undefined) return;
      const measured = node.getBoundingClientRect().height || node.offsetHeight;
      if (!Number.isFinite(measured) || measured <= 0) return;
      const previous = heightsRef.current.get(key) ?? estimatedHeight;
      const delta = measured - previous;
      if (Math.abs(delta) < 0.5) return;
      const viewportElement = viewportRef?.current;
      const adjustment = variableListMeasurementScrollAdjustment({
        delta,
        index,
        pinnedToEnd: pinnedRef.current,
        visibleStart: windowRef.current.visibleStart,
      });
      heightsRef.current.set(key, measured);
      if (viewportElement && adjustment !== 0) viewportElement.scrollTop += adjustment;
      setRevision((value) => value + 1);
      if (viewportElement && adjustment !== 0) setViewport(readViewport(viewportElement));
    };
    queueMicrotask(() => {
      if (observersRef.current.has(key)) measure();
    });
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      observersRef.current.set(key, observer);
    } else {
      observersRef.current.set(key, { disconnect() {} } as ResizeObserver);
    }
  };

  const itemRef = useCallback((itemKey: string): RefCallback<HTMLDivElement> => {
    const key = `${namespace ?? "list"}:${itemKey}`;
    const existing = refCallbacksRef.current.get(key);
    if (existing) return existing;
    const callback: RefCallback<HTMLDivElement> = (node) => attachNodeRef.current(key, node);
    refCallbacksRef.current.set(key, callback);
    if (refCallbacksRef.current.size > 512) {
      for (const candidate of refCallbacksRef.current.keys()) {
        if (!observersRef.current.has(candidate)) {
          refCallbacksRef.current.delete(candidate);
          break;
        }
      }
    }
    return callback;
  }, [namespace]);

  const scrollToItem = useCallback((itemKey: string): boolean => {
    const key = `${namespace ?? "list"}:${itemKey}`;
    const index = indexByKeyRef.current.get(key);
    const viewportElement = viewportRef?.current;
    if (index === undefined || !viewportElement) return false;
    viewportElement.scrollTop = offsets[index] ?? 0;
    setViewport(readViewport(viewportElement));
    return true;
  }, [namespace, offsets, viewportRef]);

  return { enabled, itemRef, scrollToItem, window: virtualWindow };
}

export const DEFAULT_VARIABLE_ITEM_HEIGHT = 280;
export const VARIABLE_LIST_OVERSCAN = 2;
