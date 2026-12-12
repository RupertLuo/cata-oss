import { RotateCw } from "lucide-react";
import { useState } from "react";
import { NativeWebviewSurface } from "../../platform/NativeWebviewSurface";
import { ReaderFrame } from "../../ui/patterns/reader/ReaderFrame";
import { safeSourceUrl, type FeedSource } from "./feed-model";

/** Shares the existing article browser and channel-owned storage partitions. */
export function FeedSourceReader({ source, active, onBack }: {
  source: FeedSource; active: boolean; onBack(): void;
}) {
  const [reloadToken, setReloadToken] = useState(0);
  const url = safeSourceUrl(source.url);
  const variant = source.kind === "wechat" ? "wechat" : "rss";
  return <ReaderFrame variant={variant} label="信息源原文阅读器" backLabel="返回聚合内容" onBack={onBack}
    title={<div><strong>{source.title}</strong><span>{source.sourceName}</span></div>}
    actions={<button type="button" aria-label="重新加载" disabled={!url} onClick={() => setReloadToken(v => v + 1)}><RotateCw size={15} />重新加载</button>}>
    {url ? <NativeWebviewSurface active={active} aria-label="信息源原文" owner={variant === "wechat" ? "selected-channel-wechat" : "selected-channel-rss"}
      logicalSessionId={`article:${source.id}`} reloadToken={reloadToken} url={url} /> : <p role="alert">原文地址不可用。</p>}
  </ReaderFrame>;
}
