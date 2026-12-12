import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { recordFailure } from "../../../platform/error-diagnostics";

import type {
  RssArticleResource,
  RssSourceGroupResource,
} from "../../../local-backend/selected-channel/rss/contracts";
import { CwSpinner } from "../../../ui/components/feedback/Loading";
import { RssArticleRow } from "./RssArticleRow";
import { useMeasuredVirtualList } from "../../../ui/hooks/useMeasuredVirtualList";

export function RssArticleList({
  articles,
  capped,
  category,
  loading,
  nextOffset,
  onLoadMore,
  onOpenArticle,
  onReloadLatest,
  scrollRootRef,
  sourceGroup,
}: {
  articles: RssArticleResource[];
  capped?: boolean;
  category: string | null;
  loading: boolean;
  nextOffset: number | null;
  onLoadMore(): Promise<unknown> | unknown;
  onOpenArticle(article: RssArticleResource): void;
  onReloadLatest?(): void;
  scrollRootRef: RefObject<HTMLDivElement | null>;
  sourceGroup: RssSourceGroupResource | null;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const loadingMore = useRef(false);
  const lastAutomaticAttempt = useRef<{
    category: string | null;
    offset: number;
    sourceGroup: RssSourceGroupResource | null;
  } | null>(null);
  useEffect(() => {
    lastAutomaticAttempt.current = null;
  }, [category, sourceGroup]);
  const requestMore = useCallback((automatic: boolean) => {
    if (nextOffset === null || loading || loadingMore.current) return;
    const lastAttempt = lastAutomaticAttempt.current;
    if (
      automatic
      && lastAttempt?.category === category
      && lastAttempt.offset === nextOffset
      && lastAttempt.sourceGroup === sourceGroup
    ) return;
    if (automatic) {
      lastAutomaticAttempt.current = { category, offset: nextOffset, sourceGroup };
    }
    loadingMore.current = true;
    void (async () => {
      try {
        await onLoadMore();
      } catch (error) {
        recordFailure("rss.articles.load-more", error);
      } finally {
        loadingMore.current = false;
      }
    })();
  }, [category, loading, nextOffset, onLoadMore, sourceGroup]);
  useEffect(() => {
    const root = scrollRootRef.current;
    const target = sentinel.current;
    if (!root || !target || nextOffset === null || loading) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) requestMore(true);
    }, { root, rootMargin: "100% 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading, nextOffset, requestMore, scrollRootRef]);

  const keys = articles.map((article) => article.articleId);
  const virtual = useMeasuredVirtualList({
    enabled: true,
    estimateSize: 72,
    keys,
    listRef,
    scrollRootRef,
  });

  let lastDay = virtual.window.start > 0
    ? dayKey(articles[virtual.window.start - 1]!.publishedAtMs ?? articles[virtual.window.start - 1]!.firstSeenAtMs)
    : "";
  return (
    <div aria-busy={loading} className="rss-article-list" ref={listRef}>
      {virtual.window.before > 0 ? <div aria-hidden="true" style={{ height: virtual.window.before }} /> : null}
      {articles.slice(virtual.window.start, virtual.window.end).map((article) => {
        const timestamp = article.publishedAtMs ?? article.firstSeenAtMs;
        const day = dayKey(timestamp);
        const showDay = day !== lastDay;
        lastDay = day;
        return (
          <div
            className="rss-virtual-item"
            key={article.articleId}
            ref={virtual.itemRef(article.articleId)}
          >
            {showDay ? <div className="rss-date-group">{dayLabel(timestamp)}</div> : null}
            <RssArticleRow article={article} onOpen={onOpenArticle} />
          </div>
        );
      })}
      {virtual.window.after > 0 ? <div aria-hidden="true" style={{ height: virtual.window.after }} /> : null}
      {nextOffset !== null ? (
        <div className="rss-pagination">
          <div aria-hidden="true" className="rss-pagination-sentinel" ref={sentinel} />
          <button
            className="rss-load-more secondary-button"
            disabled={loading}
            onClick={() => requestMore(false)}
            type="button"
          >
            {loading ? <><CwSpinner size={13} />加载中</> : "加载更多"}
          </button>
        </div>
      ) : null}
      {capped && onReloadLatest ? (
        <button
          className="rss-load-more secondary-button"
          disabled={loading}
          onClick={onReloadLatest}
          type="button"
        >重新加载最新文章</button>
      ) : null}
    </div>
  );
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

const DAY_FORMAT = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(timestamp) === dayKey(today.getTime())) return "今天";
  if (dayKey(timestamp) === dayKey(yesterday.getTime())) return "昨天";
  return DAY_FORMAT.format(date);
}
