import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  MAX_NAVIGATION_RAIL_WIDTH,
  MIN_NAVIGATION_RAIL_WIDTH,
  NAVIGATION_RAIL_COLLAPSE_THRESHOLD,
  readStoredNavigationRailWidth,
  storeNavigationRailWidth,
} from "../../workspace/navigation-rail-width";

export interface NavigationRailLayout {
  collapsed: boolean;
  overlayOpen: boolean;
  resizing: boolean;
  width: number;
  collapse(): void;
  expand(): void;
  setOverlayOpen(open: boolean): void;
  startResize(event: ReactPointerEvent<HTMLDivElement>): void;
}

export function useNavigationRailLayout(): NavigationRailLayout {
  const [collapsed, setCollapsed] = useState(false);
  const [overlayOpen, setOverlayOpenState] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [width, setWidth] = useState(readStoredNavigationRailWidth);
  const resizeCleanup = useRef<(() => void) | null>(null);

  const collapse = useCallback(() => {
    setCollapsed(true);
    setOverlayOpenState(false);
  }, []);
  const expand = useCallback(() => {
    setCollapsed(false);
    setOverlayOpenState(false);
  }, []);
  const setOverlayOpen = useCallback((open: boolean) => {
    setOverlayOpenState(open);
  }, []);
  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizeCleanup.current?.();
    setResizing(true);
    let pendingWidth = width;

    const move = (moveEvent: PointerEvent) => {
      pendingWidth = moveEvent.clientX;
      if (pendingWidth <= NAVIGATION_RAIL_COLLAPSE_THRESHOLD) {
        setCollapsed(true);
        setOverlayOpenState(false);
        return;
      }
      setWidth(Math.min(MAX_NAVIGATION_RAIL_WIDTH, Math.round(pendingWidth)));
    };
    const finish = (finishEvent: PointerEvent) => {
      pendingWidth = finishEvent.clientX || pendingWidth;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      resizeCleanup.current = null;
      setResizing(false);
      if (pendingWidth <= NAVIGATION_RAIL_COLLAPSE_THRESHOLD) {
        collapse();
        return;
      }
      const storedWidth = storeNavigationRailWidth(
        Math.max(MIN_NAVIGATION_RAIL_WIDTH, pendingWidth),
      );
      setWidth(storedWidth);
      expand();
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
    };
    resizeCleanup.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
  }, [collapse, expand, width]);

  useEffect(() => () => resizeCleanup.current?.(), []);

  return {
    collapsed,
    overlayOpen,
    resizing,
    width,
    collapse,
    expand,
    setOverlayOpen,
    startResize,
  };
}
