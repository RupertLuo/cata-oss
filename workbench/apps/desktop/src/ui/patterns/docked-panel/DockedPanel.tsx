import {
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import "./DockedPanel.css";

export function DockedPanelLayout({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={["catalyst-docked-layout", className].filter(Boolean).join(" ")}
      data-catalyst-docked-layout=""
    />
  );
}

export function DockedPanelMain({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={["catalyst-docked-main", className].filter(Boolean).join(" ")}
      data-catalyst-docked-main=""
    />
  );
}

type DockedSidePanelProps = HTMLAttributes<HTMLElement> & {
  defaultWidth: number;
  maxWidth: number;
  minWidth: number;
  onWidthChange?(width: number): void;
  open: boolean;
  panelRef?: RefObject<HTMLElement | null>;
  resizeDisabled?: boolean;
  resizeLabel?: string;
};

export function DockedSidePanel({
  children,
  className,
  defaultWidth,
  maxWidth,
  minWidth,
  onWidthChange,
  open,
  panelRef,
  resizeDisabled = false,
  resizeLabel = "调整侧边预览宽度",
  style,
  ...props
}: DockedSidePanelProps) {
  const [width, setWidth] = useState(() => clamp(defaultWidth, minWidth, maxWidth));
  const internalPanelRef = useRef<HTMLElement>(null);
  const resolvedPanelRef = panelRef ?? internalPanelRef;
  const dragRef = useRef<{ pointerId: number; rightEdge: number } | null>(null);
  const updateWidth = useCallback((nextWidth: number) => {
    const next = clamp(nextWidth, minWidth, maxWidth);
    setWidth(next);
    onWidthChange?.(next);
  }, [maxWidth, minWidth, onWidthChange]);

  useEffect(() => {
    setWidth((current) => {
      const next = clamp(current, minWidth, maxWidth);
      if (next !== current) onWidthChange?.(next);
      return next;
    });
  }, [maxWidth, minWidth, onWidthChange]);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      updateWidth(drag.rightEdge - event.clientX);
    };
    const end = (event: PointerEvent) => {
      if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [updateWidth]);

  if (!open) return null;

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeDisabled) return;
    dragRef.current = {
      pointerId: event.pointerId,
      rightEdge: resolvedPanelRef.current?.getBoundingClientRect().right || window.innerWidth,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };

  const resizeWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (resizeDisabled) return;
    const next = event.key === "Home"
      ? minWidth
      : event.key === "End"
        ? maxWidth
        : event.key === "ArrowLeft"
          ? width + 16
          : event.key === "ArrowRight"
            ? width - 16
            : null;
    if (next === null) return;
    event.preventDefault();
    updateWidth(next);
  };

  return (
    <aside
      {...props}
      className={["catalyst-docked-side-panel", className].filter(Boolean).join(" ")}
      data-catalyst-docked-side-panel=""
      ref={resolvedPanelRef}
      style={{
        ...style,
        "--catalyst-docked-panel-width": `${width}px`,
      } as CSSProperties}
    >
      <div
        aria-disabled={resizeDisabled || undefined}
        aria-label={resizeLabel}
        aria-orientation="vertical"
        aria-valuemax={maxWidth}
        aria-valuemin={minWidth}
        aria-valuenow={width}
        className="catalyst-docked-resize-handle"
        onKeyDown={resizeWithKeyboard}
        onPointerDown={beginResize}
        role="separator"
        tabIndex={resizeDisabled ? -1 : 0}
      />
      {children}
    </aside>
  );
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
