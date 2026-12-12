import type { CSSProperties, RefCallback, RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

export interface VirtualWindow {
  start: number;
  end: number;
  offsets: number[];
  total: number;
}

export function pruneVirtualKeyedState<TCallback, TObserver extends { disconnect(): void }>(
  keys: Iterable<string>,
  heights: Map<string, number>,
  callbacks: Map<string, TCallback>,
  observers: Map<string, TObserver>,
): void {
  const retained = new Set(keys);
  for (const key of heights.keys()) {
    if (!retained.has(key)) heights.delete(key);
  }
  for (const key of callbacks.keys()) {
    if (!retained.has(key)) callbacks.delete(key);
  }
  for (const [key, observer] of observers) {
    if (retained.has(key)) continue;
    observer.disconnect();
    observers.delete(key);
  }
}

export function computeVirtualWindow(
  heights: number[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 2,
): VirtualWindow {
  const offsets = [0];
  for (const height of heights) {
    offsets.push(offsets[offsets.length - 1] + Math.max(1, height));
  }
  const total = offsets[offsets.length - 1];
  let start = 0;
  while (start < heights.length && offsets[start + 1] <= scrollTop) start += 1;
  let end = start;
  const bottom = scrollTop + Math.max(0, viewportHeight);
  while (end < heights.length && offsets[end] < bottom) end += 1;
  return {
    start: Math.max(0, start - overscan),
    end: Math.min(heights.length, Math.max(start + 1, end) + overscan),
    offsets,
    total,
  };
}

export function useAutomationListVirtualizer({
  estimate,
  keys,
  viewportRef,
}: {
  estimate: number;
  keys: string[];
  viewportRef: RefObject<HTMLElement | null>;
}): {
  itemRef(key: string): RefCallback<HTMLElement>;
  style(index: number): CSSProperties;
  total: number;
  visible: Array<{ index: number; key: string }>;
} {
  const heights = useRef(new Map<string, number>());
  const observers = useRef(new Map<string, ResizeObserver>());
  const callbacks = useRef(new Map<string, RefCallback<HTMLElement>>());
  const keySignature = keys.join("\0");
  const [viewport, setViewport] = useState({ height: 0, scrollTop: 0 });
  const [revision, setRevision] = useState(0);
  const measured = keys.map((key) => heights.current.get(key) ?? estimate);
  const window = computeVirtualWindow(
    measured,
    viewport.scrollTop,
    viewport.height || estimate * 8,
  );
  void revision;

  const sync = useCallback(() => {
    const element = viewportRef.current;
    const next = {
      height: element?.clientHeight ?? 0,
      scrollTop: element?.scrollTop ?? 0,
    };
    setViewport((current) => current.height === next.height
      && current.scrollTop === next.scrollTop ? current : next);
  }, [viewportRef]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    sync();
    element.addEventListener("scroll", sync, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", sync);
      observer?.disconnect();
    };
  }, [keySignature, sync, viewportRef]);

  useLayoutEffect(() => {
    pruneVirtualKeyedState(
      keySignature ? keySignature.split("\0") : [],
      heights.current,
      callbacks.current,
      observers.current,
    );
  }, [keySignature]);

  useLayoutEffect(() => () => {
    observers.current.forEach((observer) => observer.disconnect());
    observers.current.clear();
    callbacks.current.clear();
    heights.current.clear();
  }, []);

  const itemRef = useCallback((key: string): RefCallback<HTMLElement> => {
    const existing = callbacks.current.get(key);
    if (existing) return existing;
    const callback: RefCallback<HTMLElement> = (node) => {
      observers.current.get(key)?.disconnect();
      observers.current.delete(key);
      if (!node) return;
      const measure = () => {
        const value = node.getBoundingClientRect().height || node.offsetHeight;
        if (!Number.isFinite(value) || value <= 0 || heights.current.get(key) === value) return;
        heights.current.set(key, value);
        setRevision((current) => current + 1);
      };
      measure();
      if (typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        observers.current.set(key, observer);
      }
    };
    callbacks.current.set(key, callback);
    return callback;
  }, []);

  return {
    itemRef,
    style: (index) => ({
      position: "absolute",
      transform: `translateY(${window.offsets[index]}px)`,
      width: "100%",
    }),
    total: window.total,
    visible: keys.slice(window.start, window.end).map((key, offset) => ({
      index: window.start + offset,
      key,
    })),
  };
}
