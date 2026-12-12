import { useLibrary } from "../../library/LibraryContext";
import { memo } from "react";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import { writeTransferSource } from "../../../platform/transfer-station-drag";

export const RssArticleRow = memo(function RssArticleRow({
  article,
  onOpen,
}: {
  article: RssArticleResource;
  onOpen(article: RssArticleResource): void;
}) {
  const library = useLibrary();
  const timestamp = article.publishedAtMs ?? article.firstSeenAtMs;
  const category = article.category?.trim();
  return (
    <article
      className="rss-article-row"
      draggable
      onContextMenu={(event) => library?.openSourceMenu(event, { kind: "rss", articleId: article.articleId, canonicalUrl: article.originalUrl }, () => onOpen(article))}
      onDragStart={(event) => writeTransferSource(
        event.dataTransfer,
        {
          kind: "rss",
          articleId: article.articleId,
          canonicalUrl: article.originalUrl,
        },
        { title: article.title, sourceLabel: article.sourceName },
      )}
    >
      <button
        aria-label={`${article.title}，${article.sourceName}`}
        className="rss-article-open"
        onClick={() => onOpen(article)}
        type="button"
      >
        <span aria-hidden="true" className="rss-article-avatar">{sourceInitial(article.sourceName)}</span>
        <span className="rss-article-body">
          <strong>{article.title}</strong>
          <span className="rss-article-meta">
            <span>{article.sourceName}</span>
            <span className="dot">·</span>
            <time dateTime={new Date(timestamp).toISOString()}>{formatTime(timestamp)}</time>
            {category ? <span className="rss-article-tag">{category}</span> : null}
          </span>
        </span>
      </button>
    </article>
  );
});

function sourceInitial(sourceName: string): string {
  const normalized = sourceName.trim();
  return normalized ? [...normalized][0] : "·";
}

const TIME_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatTime(timestamp: number): string {
  return TIME_FORMAT.format(new Date(timestamp));
}
