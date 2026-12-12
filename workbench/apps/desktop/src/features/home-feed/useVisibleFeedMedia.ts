import { useEffect, type RefObject } from "react";
import type { FeedEvent } from "./feed-model";

/** Bound work to the viewport and one screen ahead, independent of feed ranking. */
export function useVisibleFeedMedia(root: RefObject<HTMLElement | null>, events: FeedEvent[], active: boolean, owner: string, prioritize: (ids: string[]) => Promise<void>) {
  const candidates = JSON.stringify(events.filter(event => !event.sources.some(source => source.imageUrl)).map(event => event.id));
  useEffect(() => {
    const pane = root.current;
    if (!active || !pane || typeof IntersectionObserver === "undefined") return;
    const missing = new Set<string>(JSON.parse(candidates));
    const near = new Set<HTMLElement>();
    let timer: ReturnType<typeof setTimeout>;
    let lastSent = "";
    const send = (renew = false) => {
      if (document.hidden) return;
      const bounds = pane.getBoundingClientRect();
      const ids = [...near].filter(node => node.isConnected && missing.has(node.dataset.feedEventId!))
        .map(node => ({ id: node.dataset.feedEventId!, rect: node.getBoundingClientRect() }))
        .sort((a, b) => {
          const visible = (rect: DOMRect) => rect.bottom > bounds.top && rect.top < bounds.bottom;
          return Number(visible(b.rect)) - Number(visible(a.rect)) || a.rect.top - b.rect.top || a.rect.left - b.rect.left;
        }).slice(0, 24).map(item => item.id);
      const key = JSON.stringify(ids);
      if (key !== lastSent || (renew && ids.length > 0)) {
        lastSent = key;
        void prioritize(ids);
      }
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(send, 150); };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting) near.add(node); else near.delete(node);
      }
      schedule();
    }, { root: pane, rootMargin: "0px 0px 600px 0px" });
    for (const node of pane.querySelectorAll<HTMLElement>("[data-feed-event-id]")) {
      if (missing.has(node.dataset.feedEventId!)) observer.observe(node);
    }
    // Also clears old priorities when all visible photos have arrived.
    schedule();
    const renewal = setInterval(() => send(true), 45000);
    const visibility = () => {
      if (document.hidden) { lastSent = ""; void prioritize([]); }
      else send(true);
    };
    pane.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    return () => {
      clearTimeout(timer); clearInterval(renewal); observer.disconnect();
      pane.removeEventListener("scroll", schedule);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [root, candidates, active, owner, prioritize]);
}
