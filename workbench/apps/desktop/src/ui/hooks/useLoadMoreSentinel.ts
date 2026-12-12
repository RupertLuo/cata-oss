import {
  useCallback,
  useEffect,
  useRef,
  type RefObject,
} from "react";

export interface UseLoadMoreSentinelOptions {
  enabled: boolean;
  onFailure(error: unknown): void;
  onLoadMore(): Promise<unknown> | unknown;
  rootMargin?: string;
  rootRef?: RefObject<Element | null>;
}

export function useLoadMoreSentinel({
  enabled,
  onFailure,
  onLoadMore,
  rootMargin = "100% 0px",
  rootRef,
}: UseLoadMoreSentinelOptions): RefObject<HTMLDivElement | null> {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const inFlightRef = useRef(false);
  const loadMore = useCallback(() => {
    if (!enabled || inFlightRef.current) return;
    inFlightRef.current = true;
    let result: Promise<unknown> | unknown;
    try {
      result = onLoadMore();
    } catch (error) {
      onFailure(error);
      inFlightRef.current = false;
      return;
    }
    void Promise.resolve(result)
      .catch(onFailure)
      .finally(() => {
        inFlightRef.current = false;
      });
  }, [enabled, onFailure, onLoadMore]);

  useEffect(() => {
    const target = sentinelRef.current;
    if (!enabled || !target || typeof IntersectionObserver === "undefined") {
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, {
      root: rootRef?.current ?? null,
      rootMargin,
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, loadMore, rootMargin, rootRef]);

  return sentinelRef;
}
