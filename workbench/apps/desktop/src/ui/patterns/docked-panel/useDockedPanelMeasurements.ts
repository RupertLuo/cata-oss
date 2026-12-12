import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Measures the containing workspace while leaving width limits and persistence to the caller. */
export function useDockedPanelMeasurements(
  initialWorkspaceWidth: () => number,
) {
  const panelRef = useRef<HTMLElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(initialWorkspaceWidth);
  const [compactLayout, setCompactLayout] = useState(
    () => window.innerWidth < 980,
  );

  useEffect(() => {
    const update = () => setCompactLayout(window.innerWidth < 980);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useLayoutEffect(() => {
    const layout = panelRef.current?.parentElement;
    if (!layout) return;
    const update = () =>
      setWorkspaceWidth(layout.getBoundingClientRect().width);
    update();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(update);
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);

  return { compactLayout, panelRef, workspaceWidth };
}
