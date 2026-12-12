import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { RssCategoryResource } from "../../../local-backend/selected-channel/rss/contracts";
import { CatalystTabs } from "../../../ui/components/tabs/CatalystTabs";

const ALL_CATEGORIES_VALUE = "__all__";
const SCROLL_EDGE_TOLERANCE = 1;

function preferredScrollBehavior(): ScrollBehavior {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";
}

export function RssCategoryTabs({
  categories,
  onChange,
  value,
}: {
  categories: RssCategoryResource[];
  onChange(value: string | null): void;
  value: string | null;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollEdges, setScrollEdges] = useState({ before: false, after: false });
  const tabs = [{ value: null, label: "全部行业" }, ...categories.map((category) => ({
    value: category.category,
    label: category.category,
  }))];

  const syncScrollEdges = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const maximum = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const next = {
      before: viewport.scrollLeft > SCROLL_EDGE_TOLERANCE,
      after: viewport.scrollLeft < maximum - SCROLL_EDGE_TOLERANCE,
    };
    setScrollEdges((current) => current.before === next.before && current.after === next.after
      ? current
      : next);
  }, []);

  const revealTab = useCallback((index: number) => {
    if (index === 0) return;
    refs.current[index]?.scrollIntoView?.({
      behavior: preferredScrollBehavior(),
      block: "nearest",
      inline: "nearest",
    });
  }, []);

  const scrollViewport = (direction: -1 | 1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollBy({
      behavior: preferredScrollBehavior(),
      left: direction * viewport.clientWidth,
    });
  };

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    viewport.addEventListener("scroll", syncScrollEdges, { passive: true });
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(syncScrollEdges);
    observer?.observe(viewport);
    syncScrollEdges();
    return () => {
      viewport.removeEventListener("scroll", syncScrollEdges);
      observer?.disconnect();
    };
  }, [syncScrollEdges]);

  useLayoutEffect(() => {
    syncScrollEdges();
  }, [categories, syncScrollEdges]);

  useLayoutEffect(() => {
    if (value === null) return;
    const selectedIndex = categories.findIndex((category) => category.category === value);
    if (selectedIndex >= 0) revealTab(selectedIndex + 1);
  }, [categories, revealTab, value]);

  const renderTab = (
    tab: { label: string; value: string | null },
    index: number,
  ) => (
    <CatalystTabs.Tab
      className={`rss-category-tab${tab.value === value ? " is-active" : ""}`}
      key={tab.value ?? "all"}
      onFocus={() => revealTab(index)}
      ref={(element) => { refs.current[index] = element; }}
      value={tab.value ?? ALL_CATEGORIES_VALUE}
    >
      {tab.label}
    </CatalystTabs.Tab>
  );

  const scrollRegionClassName = [
    "rss-category-scroll-region",
    scrollEdges.before ? "can-scroll-before" : "",
    scrollEdges.after ? "can-scroll-after" : "",
  ].filter(Boolean).join(" ");

  return (
    <CatalystTabs.Root
      className="rss-category-tabs-root"
      onValueChange={(next) => onChange(next === ALL_CATEGORIES_VALUE ? null : next)}
      value={value ?? ALL_CATEGORIES_VALUE}
    >
      <CatalystTabs.List aria-label="行业分类" className="rss-category-tabs">
        {renderTab(tabs[0]!, 0)}
        <div className={scrollRegionClassName}>
          {scrollEdges.before ? (
            <button
              aria-label="显示前面的行业分类"
              className="rss-category-scroll-control is-previous"
              onClick={() => scrollViewport(-1)}
              type="button"
            >
              <ChevronLeft aria-hidden="true" size={15} />
            </button>
          ) : null}
          <div className="rss-category-viewport" ref={viewportRef}>
            {tabs.slice(1).map((tab, index) => renderTab(tab, index + 1))}
          </div>
          {scrollEdges.after ? (
            <button
              aria-label="显示后面的行业分类"
              className="rss-category-scroll-control is-next"
              onClick={() => scrollViewport(1)}
              type="button"
            >
              <ChevronRight aria-hidden="true" size={15} />
            </button>
          ) : null}
        </div>
      </CatalystTabs.List>
    </CatalystTabs.Root>
  );
}
