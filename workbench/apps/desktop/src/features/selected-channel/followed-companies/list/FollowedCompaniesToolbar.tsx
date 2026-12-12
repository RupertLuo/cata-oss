import { LogIn, Plus, RefreshCw, Square } from "lucide-react";

import type {
  CompanyUpdateStatusResource,
  QccLoginStatusKind,
} from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { COMPANY_MODULE_LABELS } from "../detail/module-config";
import type { AppFailure } from "../../../../local-backend/app-failure";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";

const LOGIN_LABELS: Record<QccLoginStatusKind, string> = {
  loggedIn: "企查查已登录",
  loggedOut: "企查查未登录",
  captcha: "企查查需要验证",
  rateLimited: "企查查访问受限",
  unknown: "企查查状态未知",
};

export function FollowedCompaniesToolbar({
  lastUpdateAtMs,
  loginStatus,
  mutationActive,
  onAdd,
  onLogin,
  onStartUpdate,
  onStopUpdate,
  updateStatus,
}: {
  lastUpdateAtMs: number | null;
  loginStatus: QccLoginStatusKind;
  mutationActive: boolean;
  onAdd(): void;
  onLogin(): void;
  onStartUpdate(): void;
  onStopUpdate(): void;
  updateStatus: CompanyUpdateStatusResource;
}) {
  const loggedIn = loginStatus === "loggedIn";
  const running = updateStatus.status === "running";
  const waiting = updateStatus.status === "waitingForUser";
  const updateActive = running || waiting;
  const qccBusy = mutationActive || updateActive;
  const outcome = updateOutcome(updateStatus.status);
  return (
    <div aria-label="关注企业工具栏" className="followed-companies-toolbar" role="toolbar">
      <div className="followed-companies-toolbar-status">
        <span className={`followed-companies-login-status is-${loginStatus}`}>
          {LOGIN_LABELS[loginStatus]}
        </span>
        <span className="followed-companies-last-update">
          {lastUpdateAtMs === null
            ? "尚未更新"
            : `最近更新 ${formatTimestamp(lastUpdateAtMs)}`}
        </span>
      </div>
      <div className="followed-companies-toolbar-actions">
        <button className="secondary-button" disabled={qccBusy} onClick={onLogin} type="button">
          <LogIn aria-hidden="true" size={15} />
          登录企查查
        </button>
        <button className="secondary-button" disabled={!loggedIn || qccBusy} onClick={onAdd} type="button">
          <Plus aria-hidden="true" size={15} />
          添加关注
        </button>
        {updateActive ? (
          <button
            className="secondary-button"
            disabled={mutationActive || updateStatus.stopRequested}
            onClick={onStopUpdate}
            type="button"
          >
            <Square aria-hidden="true" size={14} />
            停止更新
          </button>
        ) : (
          <button
            className="primary-button followed-companies-update-button"
            disabled={!loggedIn || mutationActive}
            onClick={onStartUpdate}
            type="button"
          >
            <RefreshCw aria-hidden="true" size={15} />
            更新全部
          </button>
        )}
      </div>
      {updateActive ? (
        <div className="followed-companies-progress" role="status">
          <span>{updateStatus.currentCompanyName ?? "正在准备下一家企业"}</span>
          <span>{updateStatus.currentModule
            ? COMPANY_MODULE_LABELS[updateStatus.currentModule]
            : "准备模块"}</span>
          <span>{updateStatus.completedCompanies} / {updateStatus.totalCompanies}</span>
        </div>
      ) : null}
      {outcome ? (
        <div className={`followed-companies-update-outcome is-${updateStatus.status}`} role="status">
          <span>{outcome}</span>
          {updateStatus.errorCode ? (
            <ErrorNotice compact context="关注企业更新失败" failure={followedFailure(updateStatus)} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function followedFailure(status: CompanyUpdateStatusResource): AppFailure {
  return status.failure ?? {
    status: null,
    code: status.errorCode || "followed_companies_update_failed",
    message: "关注企业更新未完成。",
    action: "请检查企业信息服务的登录或访问状态后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function updateOutcome(status: CompanyUpdateStatusResource["status"]): string | null {
  if (status === "failed") return "本次更新未完成，请稍后重试。";
  if (status === "partial") return "本次更新部分完成，请查看未更新或异常企业。";
  if (status === "interrupted") return "上次更新已中断，请重新更新。";
  if (status === "cancelled") return "本次更新已停止。";
  return null;
}

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));
}
