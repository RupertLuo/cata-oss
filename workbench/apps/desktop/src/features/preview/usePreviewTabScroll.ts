import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

export function usePreviewTabScroll(activeKey: string | null, tabCount: number) {
  const listRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ id: number; x: number; left: number } | null>(null);
  const suppressClick = useRef(false);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const left = list.scrollLeft > 1;
    const right = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
    setEdges((current) => current.left === left && current.right === right ? current : { left, right });
  }, []);
  const scrollTo = useCallback((left: number) => {
    const list = listRef.current;
    if (!list) return;
    list.scrollLeft = Math.max(0, Math.min(left, list.scrollWidth - list.clientWidth));
    measure();
  }, [measure]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const revealActive = () => {
      const item = list.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement;
      if (item) {
        if (item.offsetLeft < list.scrollLeft) scrollTo(item.offsetLeft);
        else if (item.offsetLeft + item.offsetWidth > list.scrollLeft + list.clientWidth) {
          scrollTo(item.offsetLeft + item.offsetWidth - list.clientWidth);
        }
      }
      measure();
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || list.scrollWidth <= list.clientWidth) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1;
      event.preventDefault();
      scrollTo(list.scrollLeft + delta * unit);
    };
    revealActive();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(revealActive);
    observer?.observe(list);
    list.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer?.disconnect();
      list.removeEventListener("wheel", wheel);
    };
  }, [activeKey, tabCount, measure, scrollTo]);

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id !== event.pointerId) return;
    dragRef.current = null;
    delete event.currentTarget.dataset.dragging;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return {
    edges,
    scrollPage: (direction: number) => {
      const list = listRef.current;
      if (list) scrollTo(list.scrollLeft + direction * Math.max(96, list.clientWidth * 0.8));
    },
    listProps: {
      ref: listRef,
      onScroll: measure,
      onPointerDownCapture: (event: PointerEvent<HTMLDivElement>) => {
        suppressClick.current = false;
        if (event.button !== 0 || event.pointerType === "touch"
          || !(event.target as HTMLElement).closest(".conversation-preview-tab-item")
          || (event.target as HTMLElement).closest(".conversation-preview-tab-close")
          || event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return;
        // Keep focus/activation for the click, so dragging across a tab does not switch files.
        event.preventDefault();
        dragRef.current = { id: event.pointerId, x: event.clientX, left: event.currentTarget.scrollLeft };
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        const delta = event.clientX - drag.x;
        if (!suppressClick.current && Math.abs(delta) < 5) return;
        suppressClick.current = true;
        event.currentTarget.dataset.dragging = "true";
        event.currentTarget.setPointerCapture?.(event.pointerId);
        scrollTo(drag.left - delta);
      },
      onPointerUp: finishDrag,
      onPointerCancel: finishDrag,
      onLostPointerCapture: finishDrag,
      onClickCapture: (event: MouseEvent<HTMLDivElement>) => {
        if (!suppressClick.current || event.detail === 0) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}
