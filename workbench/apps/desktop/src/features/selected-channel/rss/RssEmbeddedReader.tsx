import { RotateCw } from "lucide-react";
import { useState } from "react";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import { NativeWebviewSurface } from "../../../platform/NativeWebviewSurface";
import { ReaderFrame } from "../../../ui/patterns/reader/ReaderFrame";

export function RssEmbeddedReader({
  active,
  article,
  onBack,
}: {
  active: boolean;
  article: RssArticleResource;
  onBack(): void;
}) {
  const [reloadToken, setReloadToken] = useState(0);
  const url = safeArticleUrl(article.originalUrl);
  return (
    <ReaderFrame
      backLabel="返回行业信息列表"
      label="行业信息文章阅读器"
      onBack={onBack}
      variant="rss"
      title={(
        <div>
          <strong>{article.title}</strong>
          <span>{article.sourceName}</span>
        </div>
      )}
      actions={(
        <button
          aria-label="重新加载"
          disabled={!url}
          onClick={() => setReloadToken((current) => current + 1)}
          type="button"
        >
          <RotateCw aria-hidden="true" size={15} />
          重新加载
        </button>
      )}
    >
      {url ? (
        <NativeWebviewSurface
          active={active}
          aria-label="行业信息原文"
          errorMessage="行业信息原文无法打开，请检查网络后重试。"
          logicalSessionId={`article:${article.articleId}`}
          owner="selected-channel-rss"
          reloadToken={reloadToken}
          url={url}
        />
      ) : (
        <div className="rss-reader-error" role="alert">原文地址不可用。</div>
      )}
    </ReaderFrame>
  );
}

function safeArticleUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
