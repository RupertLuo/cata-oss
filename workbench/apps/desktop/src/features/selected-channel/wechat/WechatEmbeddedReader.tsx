import { Download, ExternalLink, HardDrive, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";

import type {
  WechatArticleResource,
  WechatContentResource,
} from "../../../local-backend/selected-channel/wechat";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { NativeWebviewSurface } from "../../../platform/NativeWebviewSurface";
import { WechatOfflineReader } from "./WechatOfflineReader";
import { ReaderFrame } from "../../../ui/patterns/reader/ReaderFrame";

export function WechatEmbeddedReader({
  active,
  article,
  downloading,
  onBack,
  onDownload,
  onLoadContent,
  failure,
}: {
  active: boolean;
  article: WechatArticleResource;
  downloading: boolean;
  onBack(): void;
  onDownload(articleId: string): Promise<WechatArticleResource>;
  onLoadContent(articleId: string): Promise<WechatContentResource>;
  failure?: AppFailure | null;
}) {
  const [readerArticle, setReaderArticle] = useState(article);
  const [mode, setMode] = useState<"local" | "online">(
    article.downloadState === "downloaded" ? "local" : "online",
  );
  const [reloadToken, setReloadToken] = useState(0);
  const [downloadPending, setDownloadPending] = useState(false);
  const [localFailure, setLocalFailure] = useState<AppFailure | null>(null);

  useEffect(() => {
    setReaderArticle(article);
    setMode(article.downloadState === "downloaded" ? "local" : "online");
    setLocalFailure(null);
  }, [article.articleId]);

  const download = async () => {
    if (downloading || downloadPending) return;
    setDownloadPending(true);
    try {
      const downloaded = await onDownload(readerArticle.articleId);
      setReaderArticle(downloaded);
      setMode("local");
      setLocalFailure(null);
    } catch (error) {
      recordFailure("wechat.article.download", error);
      setLocalFailure(toAppFailure(error, WECHAT_DOWNLOAD_FAILURE));
    } finally {
      setDownloadPending(false);
    }
  };

  return (
    <ReaderFrame
      backLabel="返回文章列表"
      label="微信公众号文章阅读器"
      onBack={onBack}
      variant="wechat"
      title={(
        <div className="wechat-reader-title">
          <span>{mode === "local" ? "离线快照" : "在线原文"}</span>
          <strong>{readerArticle.title ?? "微信公众号文章"}</strong>
        </div>
      )}
      actions={(
        <div className="wechat-reader-actions">
          {mode === "online" ? (
            <button
              aria-label="重新加载"
              className="wechat-reader-action"
              onClick={() => setReloadToken((current) => current + 1)}
              type="button"
            >
              <RotateCw aria-hidden="true" size={15} />
              重新加载
            </button>
          ) : null}
          {readerArticle.downloadState === "notDownloaded" ? (
            <button
              aria-label="下载文章"
              className="wechat-reader-action"
              disabled={downloading || downloadPending}
              onClick={() => void download()}
              type="button"
            >
              <Download aria-hidden="true" size={15} />
              {downloading || downloadPending ? "下载中" : "下载"}
            </button>
          ) : null}
          {readerArticle.downloadState === "downloaded" && mode === "local" ? (
            <button
              aria-label="查看在线原文"
              className="wechat-reader-action"
              onClick={() => setMode("online")}
              type="button"
            >
              <ExternalLink aria-hidden="true" size={15} />
              在线原文
            </button>
          ) : null}
          {readerArticle.downloadState === "downloaded" && mode === "online" ? (
            <button
              aria-label="查看离线版本"
              className="wechat-reader-action"
              onClick={() => setMode("local")}
              type="button"
            >
              <HardDrive aria-hidden="true" size={15} />
              离线版本
            </button>
          ) : null}
        </div>
      )}
      notice={failure ?? localFailure ? (
        <ErrorNotice compact context="微信公众号文章下载失败" failure={(failure ?? localFailure)!} />
      ) : null}
    >
      {mode === "online" ? (
        <NativeWebviewSurface
          active={active}
          logicalSessionId={`article:${readerArticle.articleId}`}
          owner="selected-channel-wechat"
          reloadToken={reloadToken}
          url={readerArticle.originalUrl}
        />
      ) : (
        <WechatOfflineReader
          articleId={readerArticle.articleId}
          onLoadContent={onLoadContent}
        />
      )}
    </ReaderFrame>
  );
}

const WECHAT_DOWNLOAD_FAILURE: AppFailure = {
  action: "请检查网络后重试。",
  code: "wechat_article_download_failed",
  diagnostic: null,
  message: "微信公众号文章下载失败。",
  retryable: true,
  status: null,
};
