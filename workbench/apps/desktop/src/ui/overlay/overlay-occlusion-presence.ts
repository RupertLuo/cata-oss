import { type RefObject, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

const activeOcclusions = new Set<symbol>();
const listeners = new Set<() => void>();
const NATIVE_SURFACE_SELECTOR = '[data-catalyst-native-surface="true"]';

export function useOverlayOcclusionRegistration(active: boolean): void {
  const token = useRef(Symbol("catalyst-overlay-occlusion"));

  useLayoutEffect(() => {
    if (!active) return;
    const currentToken = token.current;
    activeOcclusions.add(currentToken);
    emit();
    return () => {
      activeOcclusions.delete(currentToken);
      emit();
    };
  }, [active]);
}

/**
 * Electron native BrowserViews / WebContentsViews always paint above HTML DOM overlays.
 * Register occlusion only when a floating menu popup actually intersects a visible native surface,
 * keeping adjacent native previews live when menus stay within their own pane.
 */
export function useNativeSurfaceOverlapOcclusion(
  popupRef: RefObject<HTMLElement | null>,
): void {
  const [overlaps, setOverlaps] = useState(false);

  useLayoutEffect(() => {
    const check = () => {
      const popup = popupRef.current;
      if (!popup || !popup.isConnected) {
        setOverlaps(false);
        return;
      }
      const rect = popup.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        setOverlaps(false);
        return;
      }
      const surfaces = document.querySelectorAll<HTMLElement>(NATIVE_SURFACE_SELECTOR);
      let hit = false;
      for (const surface of surfaces) {
        if (surface.closest('[hidden], [data-catalyst-native-surface-hidden="true"]')) {
          continue;
        }
        const bounds = surface.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) continue;
        if (
          rect.left < bounds.right &&
          rect.right > bounds.left &&
          rect.top < bounds.bottom &&
          rect.bottom > bounds.top
        ) {
          hit = true;
          break;
        }
      }
      setOverlaps(hit);
    };

    check();
    const frame = requestAnimationFrame(check);
    window.addEventListener("resize", check);
    window.addEventListener("scroll", check, true);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    if (popupRef.current && observer) observer.observe(popupRef.current);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", check);
      window.removeEventListener("scroll", check, true);
      observer?.disconnect();
    };
  }, [popupRef]);

  useOverlayOcclusionRegistration(overlaps);
}

export function useOverlayOcclusionPresent(): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): boolean {
  return activeOcclusions.size > 0;
}

function emit(): void {
  for (const listener of listeners) listener();
}
