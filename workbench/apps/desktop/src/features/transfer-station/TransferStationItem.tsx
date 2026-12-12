import {
  Building2,
  File,
  FileText,
  Newspaper,
  RefreshCw,
  Rss,
  Trash2,
  X,
} from "lucide-react";

import type { TransferStationItem as Item } from "../../local-backend/transfer-station";
import type { AppFailure } from "../../local-backend/app-failure";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

export function TransferStationItem({
  composerError,
  item,
  onDismissComposerError,
  onRemove,
  onRetry,
  operationFailures = [],
}: {
  composerError?: string;
  item: Item;
  onDismissComposerError(): void;
  onRemove(): void;
  onRetry(): void;
  operationFailures?: AppFailure[];
}) {
  const ready = item.status === "ready";
  const label = sourceLabel(item.sourceKind);
  return (
    <article
      aria-label={`${item.title}，${label}，${statusLabel(item)}`}
      className={`transfer-station-item is-${item.status}`}
      draggable={ready}
      onDragStart={(event) => {
        if (ready) writeTransferStationItem(event.dataTransfer, item.id);
      }}
    >
      <span aria-hidden="true" className="transfer-station-source-icon">
        {sourceIcon(item.sourceKind)}
      </span>
      <span className="transfer-station-item-copy">
        <strong title={item.title}>{item.title}</strong>
        <small>{label} · {statusLabel(item)}</small>
        {item.error ? (
          <span className="transfer-station-item-error" role="alert">
            {item.error.message}
          </span>
        ) : null}
        {operationFailures.map((failure, index) => (
          <ErrorNotice compact context="中转站条目操作失败" failure={failure} key={`${index}:${failure.code}`} />
        ))}
        {composerError && operationFailures.length === 0 ? (
          <span className="transfer-station-composer-error" role="alert">
            <span>{`${composerError}请调整当前对话后重新拖入。`}</span>
            <button
              aria-label={`关闭 ${item.title} 的对话提示`}
              onClick={onDismissComposerError}
              type="button"
            >
              <X aria-hidden="true" size={12} />
            </button>
          </span>
        ) : null}
      </span>
      <span className="transfer-station-item-actions">
        {item.status === "failed" && item.error?.retryable ? (
          <button aria-label={`重试 ${item.title}`} onClick={onRetry} type="button">
            <RefreshCw aria-hidden="true" size={14} />
          </button>
        ) : null}
        <button aria-label={`移除 ${item.title}`} onClick={onRemove} type="button">
          <Trash2 aria-hidden="true" size={14} />
        </button>
      </span>
    </article>
  );
}

function sourceIcon(kind: Item["sourceKind"]) {
  switch (kind) {
    case "wechat": return <Newspaper size={16} />;
    case "rss": return <Rss size={16} />;
    case "followedCompany": return <Building2 size={16} />;
    case "brokerReport": return <FileText size={16} />;
    case "file": return <File size={16} />;
  }
}

function sourceLabel(kind: Item["sourceKind"]): string {
  switch (kind) {
    case "wechat": return "公众号";
    case "rss": return "RSS";
    case "followedCompany": return "关注企业";
    case "brokerReport": return "研报";
    case "file": return "文件";
  }
}

function statusLabel(item: Item): string {
  switch (item.status) {
    case "preparing": return "准备中";
    case "ready": return "可拖入对话";
    case "failed": return item.error?.retryable ? "准备失败，可重试" : "不可用";
  }
}
