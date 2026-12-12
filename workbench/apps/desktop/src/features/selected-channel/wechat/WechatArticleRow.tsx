import { useLibrary } from "../../library/LibraryContext";
// Boundary: Workbench Renderer Selected Channel article row; presents account identity and delegates all actions to Local Backend bindings.
import { Download } from "lucide-react";
import { memo, type RefCallback, useState } from "react";
import { recordFailure } from "../../../platform/error-diagnostics";

import type { WechatAccountResource, WechatArticleResource } from "../../../local-backend/selected-channel/wechat";
import { writeTransferSource } from "../../../platform/transfer-station-drag";
import { WechatAccountAvatar } from "./WechatAccountAvatar";

interface WechatArticleRowProps {
  account?: WechatAccountResource;
  article: WechatArticleResource;
  downloading: boolean;
  onDownload?: (articleId: string) => Promise<unknown>;
  onLoadAccountAvatar?: (accountId: string) => Promise<string>;
  onOpen?: (article: WechatArticleResource) => void;
  measureRef?: RefCallback<HTMLElement>;
}

function WechatArticleRowView({
  account,
  article,
  downloading,
  onDownload,
  onLoadAccountAvatar,
  onOpen,
  measureRef,
}: WechatArticleRowProps) {
  const library = useLibrary();
  const [pending, setPending] = useState(false);
  const title = article.parseStatus === "failed"
    ? "文章信息读取失败"
    : article.title ?? "正在读取文章信息";
  const summary = article.summary?.trim() || null;
  const accountName = account?.nickname ?? article.accountName ?? "未知公众号";
  const busy = downloading || pending;
  const download = async () => {
    if (!onDownload || busy) return;
    setPending(true);
    try {
      await onDownload(article.articleId);
    } catch (error) {
      recordFailure("wechat.article.download", error);
    } finally {
      setPending(false);
    }
  };
  return (
    <article
      className={`wechat-article-row is-${article.parseStatus} is-${article.downloadState}`}
      draggable
      onContextMenu={(event) => library?.openSourceMenu(event, { kind: "wechat", articleId: article.articleId, canonicalUrl: article.originalUrl }, () => onOpen?.(article))}
      ref={measureRef}
      onDragStart={(event) => writeTransferSource(
        event.dataTransfer,
        {
          kind: "wechat",
          articleId: article.articleId,
          canonicalUrl: article.originalUrl,
        },
        { title, sourceLabel: accountName },
      )}
    >
      <div className="wechat-article-main">
        <button
          aria-label={`打开文章：${title}`}
          className="wechat-article-open"
          disabled={!onOpen}
          onClick={() => onOpen?.(article)}
          type="button"
        >
          <span className="wechat-article-source">
            {account && onLoadAccountAvatar ? (
              <WechatAccountAvatar
                available={account.avatarAvailable}
                discoverMissing
                load={onLoadAccountAvatar}
                nickname={account.nickname}
                resourceKey={account.accountId}
              />
            ) : (
              <span aria-hidden="true" className="wechat-account-avatar is-placeholder">
                {accountName.slice(0, 1)}
              </span>
            )}
            <span>{accountName}</span>
          </span>
          <span className="wechat-article-copy">
            <strong>{title}</strong>
            {summary ? <small className="wechat-article-summary">{summary}</small> : null}
          </span>
        </button>
        <div className="wechat-article-actions">
          {article.publishedAtMs ? (
            <time dateTime={new Date(article.publishedAtMs).toISOString()}>
              {formatArticleDate(article.publishedAtMs)}
            </time>
          ) : null}
          <span className="wechat-article-state">
            {article.parseStatus === "pending" ? "读取中" : null}
            {article.parseStatus === "failed"
              ? "可重试"
              : article.downloadState === "downloaded" ? "已下载" : "在线 · 未下载"}
          </span>
          {article.downloadState === "notDownloaded" ? (
            <button
              aria-label={`下载 ${title}`}
              className="wechat-article-download"
              disabled={!onDownload || busy}
              onClick={() => void download()}
              type="button"
            >
              <Download aria-hidden="true" size={14} />
              {busy ? "下载中" : "下载"}
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export const WechatArticleRow = memo(WechatArticleRowView);

function formatArticleDate(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp)).replaceAll("/", "-");
}
