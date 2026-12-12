// Boundary: Workbench Renderer left-nav hover-intent controller; owns open state without invoking Runtime.

import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_OPEN_DELAY_MS = 400;

export type HoverInfoCardHandlers = {
  onMouseEnter: (event: MouseEvent<HTMLElement>) => void;
  onMouseLeave: () => void;
};

export type HoverInfoCardController = {
  open: boolean;
  anchorRect: DOMRect | null;
  dismiss: () => void;
  handlers: HoverInfoCardHandlers;
};

/**
 * Manages hover-intent for a nav row info card: opens after a short delay so it
 * does not flash on quick pass-overs, and closes immediately on mouse leave.
 */
export function useHoverInfoCard(openDelayMs: number = DEFAULT_OPEN_DELAY_MS): HoverInfoCardController {
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const onMouseEnter = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      setAnchorRect(rect);
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setOpen(true);
      }, openDelayMs);
    },
    [clearTimer, openDelayMs],
  );

  const dismiss = useCallback(() => {
    clearTimer();
    setOpen(false);
    setAnchorRect(null);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  return {
    anchorRect,
    dismiss,
    handlers: { onMouseEnter, onMouseLeave: dismiss },
    open,
  };
}
