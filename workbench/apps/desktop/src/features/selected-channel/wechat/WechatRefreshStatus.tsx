import {
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Clock3,
  LoaderCircle,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import { useState } from "react";

import type {
  WechatAccountResource,
  WechatRefreshStatusResource,
} from "../../../local-backend/selected-channel/wechat";
import type { AppFailure } from "../../../local-backend/app-failure";
import { CatalystPopover } from "../../../ui/components/popover/CatalystPopover";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";

export function WechatRefreshStatus({
  accounts = [],
  catchingUp,
  lastUpdate,
  status,
}: {
  accounts?: WechatAccountResource[];
  catchingUp: boolean;
  lastUpdate: number | null;
  status: WechatRefreshStatusResource;
}) {
  const [open, setOpen] = useState(false);
  const label = statusLabel(status, catchingUp, lastUpdate);
  const retainedFailure = status.errorCode
    ? wechatFailure(status)
    : firstWechatResultFailure(status) ?? firstWechatAccountFailure(accounts);
  const retainedFailureContext = status.errorCode || firstWechatResultFailure(status)
    ? "公众号同步失败"
    : `${accounts.find((account) => account.subscribed
      && (account.lastUpdateFailure || account.lastUpdateError))?.nickname
      ?? "公众号"} 同步失败`;

  const completed = status.total > 0 ? Math.min(status.completed, status.total) : 0;
  const progress = status.total > 0 ? completed / status.total * 100 : 0;
  return (
    <CatalystPopover.Root onOpenChange={setOpen} open={open}>
      <div className="wechat-sync-status" data-status={status.status}>
      <CatalystPopover.Trigger
        aria-expanded={open}
        aria-label={`同步状态：${label}`}
        className="wechat-sync-status-trigger"
      >
        <StatusIcon status={status.status} />
        <span className="wechat-sync-status-label" role="status">{label}</span>
        <ChevronDown
          aria-hidden="true"
          className={open ? "is-open" : undefined}
          size={13}
        />
      </CatalystPopover.Trigger>
      <CatalystPopover.Portal>
        <CatalystPopover.Positioner align="end" sideOffset={8}>
          <CatalystPopover.Popup
            aria-label="公众号同步状态"
            className="wechat-sync-status-popover"
          >
          <header>
            <strong>同步状态</strong>
            <span data-status={status.status}>{statusName(status.status)}</span>
          </header>
          <div className="wechat-sync-status-body">
            <p>{statusDescription(status, catchingUp, lastUpdate)}</p>
            {retainedFailure ? (
              <ErrorNotice compact context={retainedFailureContext} failure={retainedFailure} />
            ) : null}
            {status.status === "running" && status.total > 0 ? (
              <div className="wechat-sync-progress">
                <div className="wechat-sync-progress-copy">
                  <span>{status.phase === "metadata" ? "整理文章信息" : "同步公众号文章"}</span>
                  <strong>已处理 {completed} / {status.total} 个公众号</strong>
                </div>
                <div
                  aria-label="公众号同步进度"
                  aria-valuemax={status.total}
                  aria-valuemin={0}
                  aria-valuenow={completed}
                  className="wechat-sync-progress-track"
                  role="progressbar"
                >
                  <span style={{ width: `${progress}%` }} />
                </div>
              </div>
            ) : null}
            {status.summary && status.summary.accountTotal > 0 ? (
              <div className="wechat-sync-summary">
                <span>
                  成功 {status.summary.accountSucceeded} / {status.summary.accountTotal} 个公众号
                </span>
                <span>发现 {status.summary.articleDiscovered} 篇文章</span>
              </div>
            ) : null}
            {lastUpdate !== null ? (
              <div className="wechat-sync-last-update">
                <span>最近成功同步</span>
                <time dateTime={new Date(lastUpdate).toISOString()}>
                  {formatUpdate(lastUpdate)}
                </time>
              </div>
            ) : null}
          </div>
          <footer>系统会自动同步，无需手动操作。</footer>
          </CatalystPopover.Popup>
        </CatalystPopover.Positioner>
      </CatalystPopover.Portal>
    </div>
    </CatalystPopover.Root>
  );
}

function wechatFailure(status: WechatRefreshStatusResource): AppFailure {
  return status.failure ?? {
    status: null,
    code: status.errorCode || "wechat_refresh_failed",
    message: "公众号自动同步未完成。",
    action: "请检查网络或登录状态；系统也会稍后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function firstWechatResultFailure(status: WechatRefreshStatusResource): AppFailure | null {
  const failed = status.summary?.results.find((result) => !result.succeeded && (
    result.failure !== null && result.failure !== undefined || result.errorCode !== null
  ));
  if (!failed) return null;
  return failed.failure ?? {
    status: null,
    code: failed.errorCode || "wechat_refresh_failed",
    message: "该公众号的自动同步未完成。",
    action: "请检查来源状态；系统也会稍后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function firstWechatAccountFailure(accounts: WechatAccountResource[]): AppFailure | null {
  const failed = accounts.find((account) => account.subscribed
    && (account.lastUpdateFailure || account.lastUpdateError));
  if (!failed) return null;
  return failed.lastUpdateFailure ?? {
    status: null,
    code: failed.lastUpdateError || "wechat_refresh_failed",
    message: "该公众号的自动同步未完成。",
    action: "请检查来源状态；系统也会稍后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function StatusIcon({ status }: { status: WechatRefreshStatusResource["status"] }) {
  if (status === "running") {
    return <LoaderCircle aria-hidden="true" className="is-spinning" size={14} />;
  }
  if (status === "completed") return <CheckCircle2 aria-hidden="true" size={14} />;
  if (status === "partial") return <TriangleAlert aria-hidden="true" size={14} />;
  if (status === "offline") return <WifiOff aria-hidden="true" size={14} />;
  if (status === "failed") return <CircleAlert aria-hidden="true" size={14} />;
  return <Clock3 aria-hidden="true" size={14} />;
}

function statusLabel(
  status: WechatRefreshStatusResource,
  catchingUp: boolean,
  lastUpdate: number | null,
): string {
  if (status.status === "running") {
    const prefix = catchingUp ? "正在补齐" : "正在同步";
    return status.total > 0 ? `${prefix} ${Math.min(status.completed, status.total)}/${status.total}` : prefix;
  }
  if (status.status === "completed") {
    return lastUpdate === null ? "同步完成" : `已同步 · ${formatUpdate(lastUpdate)}`;
  }
  if (status.status === "partial") return "部分内容待重试";
  if (status.status === "offline") return "当前离线";
  if (status.status === "failed") return "同步失败";
  return lastUpdate === null ? "尚未同步" : `已同步 · ${formatUpdate(lastUpdate)}`;
}

function statusName(status: WechatRefreshStatusResource["status"]): string {
  if (status === "running") return "同步中";
  if (status === "completed") return "已完成";
  if (status === "partial") return "部分完成";
  if (status === "offline") return "离线";
  if (status === "failed") return "失败";
  return "等待中";
}

function statusDescription(
  status: WechatRefreshStatusResource,
  catchingUp: boolean,
  lastUpdate: number | null,
): string {
  if (status.status === "running") {
    if (catchingUp) return "正在补齐离线期间的文章。";
    return status.phase === "metadata" ? "正在整理文章信息。" : "正在获取公众号文章。";
  }
  if (status.status === "completed") return "本轮自动同步已完成。";
  if (status.status === "partial") return "部分公众号待重试，已同步内容不受影响。";
  if (status.status === "offline") return "当前离线，继续显示已保存文章。";
  if (status.status === "failed") return "自动同步暂时失败，系统会稍后重试。";
  return lastUpdate === null ? "系统将在可用时自动开始同步。" : "系统会按计划自动同步公众号文章。";
}

function formatUpdate(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));
}
