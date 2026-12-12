import { useState } from "react";

import type { CompanyUpdateStatusResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { toAppFailure, type AppFailure } from "../../../../local-backend/app-failure";
import { recordFailure } from "../../../../platform/error-diagnostics";
import { QccLoginSurface } from "../../../../platform/QccLoginSurface";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";

export function VerificationView({
  active,
  onClose,
  resumeUpdate,
  runId,
  failure = null,
}: {
  active: boolean;
  onClose(): void;
  resumeUpdate(runId: string): Promise<CompanyUpdateStatusResource>;
  runId: string;
  failure?: AppFailure | null;
}) {
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [localFailure, setLocalFailure] = useState<AppFailure | null>(null);
  const check = async () => {
    setChecking(true);
    setMessage(null);
    setLocalFailure(null);
    try {
      const status = await resumeUpdate(runId);
      if (status.status === "waitingForUser") {
        setMessage("尚未检测到可继续状态，请完成处理后再检查。");
      } else {
        onClose();
      }
    } catch (error) {
      recordFailure("followed-companies.verification.resume", error);
      setLocalFailure(toAppFailure(error, VERIFICATION_FAILURE));
    } finally {
      setChecking(false);
    }
  };
  return (
    <section aria-label="企查查处理页面" className="followed-companies-verification-view">
      <div
        aria-label="企查查处理工具栏"
        className="followed-companies-verification-toolbar"
        role="toolbar"
      >
        <strong>处理企查查页面</strong>
        <button
          className="primary-button"
          disabled={checking}
          onClick={() => void check()}
          type="button"
        >{checking ? "检查中…" : "处理完成"}</button>
        <button className="secondary-button" disabled={checking} onClick={onClose} type="button">
          关闭
        </button>
      </div>
      {message ? <p role="status">{message}</p> : null}
      {failure ?? localFailure ? (
        <ErrorNotice
          compact
          context="企查查处理状态检查失败"
          failure={(failure ?? localFailure)!}
        />
      ) : null}
      <div className="followed-companies-verification-surface">
        <QccLoginSurface active={active} />
      </div>
    </section>
  );
}

const VERIFICATION_FAILURE: AppFailure = {
  action: "请重试。",
  code: "qcc_verification_check_failed",
  diagnostic: null,
  message: "处理状态暂时无法检查。",
  retryable: true,
  status: null,
};
