import { useEffect, useState } from "react";

import type { WechatContentResource } from "../../../local-backend/selected-channel/wechat";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";
import { LoadingView } from "../../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { materializeLocalArticle } from "./local-article";

export function WechatOfflineReader({
  articleId,
  onLoadContent,
}: {
  articleId: string;
  onLoadContent?: (articleId: string) => Promise<WechatContentResource>;
}) {
  const [documentUrl, setDocumentUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "idle" | "error">("loading");
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [retryGeneration, setRetryGeneration] = useState(0);
  useEffect(() => {
    let disposed = false;
    let objectUrl: string | null = null;
    setDocumentUrl(null);
    setStatus("loading");
    setFailure(null);
    if (!onLoadContent) {
      setStatus("error");
      setFailure(OFFLINE_CONTENT_FAILURE);
      return;
    }
    void onLoadContent(articleId)
      .then(
        (content) => {
          try {
            const document = materializeLocalArticle(content);
            objectUrl = URL.createObjectURL(new Blob([document.srcDoc], { type: "text/html" }));
            if (!disposed) {
              setDocumentUrl(objectUrl);
              setStatus("idle");
            } else {
              URL.revokeObjectURL(objectUrl);
              objectUrl = null;
            }
          } catch (error) {
            recordFailure("wechat.offline-content.materialize", error);
            if (!disposed) {
              setFailure(toAppFailure(error, OFFLINE_CONTENT_FAILURE));
              setStatus("error");
            }
          }
        },
        (error) => {
          recordFailure("wechat.offline-content.load", error);
          if (!disposed) {
            setFailure(toAppFailure(error, OFFLINE_CONTENT_FAILURE));
            setStatus("error");
          }
        },
      );
    return () => {
      disposed = true;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [articleId, onLoadContent, retryGeneration]);
  return (
    <div className="wechat-local-reader">
      {status === "loading" ? <LoadingView label="正在打开离线快照…" variant="region" /> : null}
      {status === "error" && failure ? (
        <>
          <ErrorNotice compact context="微信公众号离线快照读取失败" failure={failure} />
          {failure.retryable ? (
            <button
              className="wechat-local-reader__retry"
              onClick={() => setRetryGeneration((generation) => generation + 1)}
              type="button"
            >
              重试
            </button>
          ) : null}
        </>
      ) : null}
      {documentUrl ? <iframe sandbox="" src={documentUrl} title="公众号原文离线快照" /> : null}
    </div>
  );
}

const OFFLINE_CONTENT_FAILURE: AppFailure = {
  action: "请重新打开文章或稍后重试。",
  code: "wechat_content_read_failed",
  diagnostic: null,
  message: "离线快照无法读取。",
  retryable: true,
  status: null,
};
