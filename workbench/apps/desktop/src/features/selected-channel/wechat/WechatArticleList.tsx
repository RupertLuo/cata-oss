import { type RefObject, useMemo, useRef } from "react";
import type {
  WechatAccountResource,
  WechatArticleResource,
  WechatRefreshStatusResource,
} from "../../../local-backend/selected-channel/wechat";
import { CwSpinner, SkeletonList } from "../../../ui/components/feedback/Loading";
import { WechatArticleRow } from "./WechatArticleRow";
import { useMeasuredVirtualList } from "../../../ui/hooks/useMeasuredVirtualList";

export function WechatArticleList({
  articleMutations,
  accounts,
  articles,
  capped,
  emptyState,
  loading,
  nextOffset,
  onDownloadArticle,
  onLoadAccountAvatar,
  onLoadMore,
  onOpenArticle,
  onReloadLatest,
  refreshStatus,
  scrollRootRef: providedScrollRootRef,
}: {
  articleMutations: Record<string, string>;
  accounts: WechatAccountResource[];
  articles: WechatArticleResource[];
  capped?: boolean;
  emptyState: "waitingFirstSync" | "empty";
  loading: boolean;
  nextOffset: number | null;
  onDownloadArticle?: (articleId: string) => Promise<unknown>;
  onLoadAccountAvatar?: (accountId: string) => Promise<string>;
  onLoadMore: () => void;
  onOpenArticle?: (article: WechatArticleResource) => void;
  onReloadLatest?: () => void;
  refreshStatus?: WechatRefreshStatusResource;
  scrollRootRef?: RefObject<HTMLElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const fallbackScrollRootRef = useRef<HTMLElement>(null);
  const scrollRootRef = providedScrollRootRef ?? fallbackScrollRootRef;
  const accountsById = useMemo(
    () => new Map(accounts.map((account) => [account.accountId, account])),
    [accounts],
  );
  const keys = useMemo(() => articles.map((article) => article.articleId), [articles]);
  const virtual = useMeasuredVirtualList({
    enabled: true,
    estimateSize: 112,
    keys,
    listRef,
    scrollRootRef,
  });
  const { itemRef, window } = virtual;
  const rows = useMemo(() => articles.slice(window.start, window.end).map((article) => (
    <WechatArticleRow
      account={accountsById.get(article.accountId)}
      article={article}
      downloading={articleMutations[article.articleId]?.startsWith("article.download:") === true}
      key={article.articleId}
      measureRef={itemRef(article.articleId)}
      onDownload={onDownloadArticle}
      onLoadAccountAvatar={onLoadAccountAvatar}
      onOpen={onOpenArticle}
    />
  )), [
    accountsById,
    articleMutations,
    articles,
    itemRef,
    onDownloadArticle,
    onLoadAccountAvatar,
    onOpenArticle,
    window.end,
    window.start,
  ]);
  return (
    <>
      <div aria-busy={loading} className="wechat-article-list" ref={listRef}>
        {virtual.window.before > 0 ? <div aria-hidden="true" style={{ height: virtual.window.before }} /> : null}
        {rows}
        {virtual.window.after > 0 ? <div aria-hidden="true" style={{ height: virtual.window.after }} /> : null}
        {!loading && articles.length === 0 ? (
          <div className="wechat-empty-state">
            {emptyState === "waitingFirstSync" && refreshStatus?.status === "running"
              ? (
                <>
                  <span className="wechat-empty-sync-title">
                    <CwSpinner size={14} />
                    <strong>正在进行首次同步</strong>
                  </span>
                  <span>{firstSyncProgress(refreshStatus)}</span>
                </>
              )
              : (
                <>
                  <strong>{emptyState === "waitingFirstSync" ? "等待首次同步" : "还没有文章"}</strong>
                  <span>{emptyState === "waitingFirstSync"
                    ? "系统获取文章后会自动出现。"
                    : "订阅后会自动同步最近文章。"}</span>
                </>
              )}
          </div>
        ) : null}
        {loading && articles.length === 0 ? <SkeletonList label="正在读取文章目录" rows={5} /> : null}
      </div>
      {nextOffset !== null ? (
        <button
          className="secondary-button wechat-load-more"
          disabled={loading}
          onClick={onLoadMore}
          type="button"
        >{loading ? <><CwSpinner size={12} />加载更多</> : "加载更多"}</button>
      ) : null}
      {capped && onReloadLatest ? (
        <button
          className="secondary-button wechat-load-more"
          disabled={loading}
          onClick={onReloadLatest}
          type="button"
        >重新加载最新文章</button>
      ) : null}
    </>
  );
}

function firstSyncProgress(status: WechatRefreshStatusResource): string {
  if (status.phase === "metadata") return "正在整理文章信息";
  if (status.total <= 0) return "正在获取公众号更新";
  return `已处理 ${Math.min(status.completed, status.total)} / ${status.total} 个公众号`;
}
