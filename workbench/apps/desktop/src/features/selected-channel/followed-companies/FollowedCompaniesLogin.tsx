import { ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { QccLoginStatusResource } from "../../../local-backend/selected-channel/followed-companies/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { QccLoginSurface } from "../../../platform/QccLoginSurface";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";

const clampZoom = (value: number) => Math.max(0.5, Math.min(1.5, Math.round(value * 10) / 10));

export function FollowedCompaniesLogin({
  active,
  checkLogin,
  finishLogin,
  failure = null,
  onClosed,
}: {
  active: boolean;
  checkLogin(): Promise<QccLoginStatusResource>;
  finishLogin(): Promise<unknown>;
  failure?: AppFailure | null;
  onClosed(): void;
}) {
  const [surfaceActive, setSurfaceActive] = useState(true);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [localFailure, setLocalFailure] = useState<AppFailure | null>(null);
  // 企查查登录页较宽,默认缩到 80% 以放下整条顶栏(含登录按钮);用户可用工具栏按钮再调。
  const [zoom, setZoom] = useState(0.8);
  const mountedRef = useRef(true);
  const finishRef = useRef<Promise<void> | null>(null);
  const finishLoginRef = useRef(finishLogin);
  const onClosedRef = useRef(onClosed);
  finishLoginRef.current = finishLogin;
  onClosedRef.current = onClosed;
  const releaseLease = useCallback(() => {
    if (finishRef.current) return finishRef.current;
    const operation = (async () => finishLoginRef.current())()
      .catch(recordFailureHandler("followed-companies.login.finish"))
      .then(() => undefined);
    finishRef.current = operation;
    return operation;
  }, []);
  const closeAfterRelease = useCallback(async () => {
    await releaseLease();
    if (!mountedRef.current) return;
    flushSync(() => setSurfaceActive(false));
    await nextTask();
    if (mountedRef.current) onClosedRef.current();
  }, [releaseLease]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) void closeAfterRelease();
  }, [active, closeAfterRelease]);

  const check = async () => {
    setChecking(true);
    setMessage(null);
    setLocalFailure(null);
    try {
      const resource = await checkLogin();
      if (resource.status === "loggedIn") {
        // A successful check does NOT release the managed-login lease on Local Backend
        // (the wired endpoint only reads status). Release it explicitly via
        // finishLogin before closing, otherwise the interactive-login lease
        // leaks and blocks every QCC operation until it expires.
        await closeAfterRelease();
      } else {
        setMessage(resource.status === "captcha"
          ? "企查查需要完成验证，请处理后重试。"
          : resource.status === "rateLimited"
            ? "企查查访问受限，请稍后重试。"
            : "尚未检测到企查查登录，请完成登录后重试。");
      }
    } catch (error) {
      recordFailure("followed-companies.login.check", error);
      setLocalFailure(toAppFailure(error, LOGIN_CHECK_FAILURE));
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };
  return (
    <section aria-label="企查查登录" className="followed-companies-login">
      <div className="followed-companies-login-toolbar">
        <div>
          <strong>登录企查查</strong>
          <span>登录状态由受管浏览器保存，Workbench 不存储账号或 Cookie。</span>
        </div>
        <div className="qcc-zoom-control" role="group" aria-label="页面缩放">
          <button
            aria-label="缩小"
            disabled={zoom <= 0.5}
            onClick={() => setZoom((value) => clampZoom(value - 0.1))}
            type="button"
          >
            <ZoomOut aria-hidden="true" size={15} />
          </button>
          <span aria-live="polite">{Math.round(zoom * 100)}%</span>
          <button
            aria-label="放大"
            disabled={zoom >= 1.5}
            onClick={() => setZoom((value) => clampZoom(value + 0.1))}
            type="button"
          >
            <ZoomIn aria-hidden="true" size={15} />
          </button>
        </div>
        <button className="primary-button" disabled={checking} onClick={() => void check()} type="button">
          {checking ? "检查中…" : "完成登录检查"}
        </button>
        <button className="secondary-button" disabled={checking} onClick={() => void closeAfterRelease()} type="button">
          关闭
        </button>
      </div>
      {message ? <p role="status">{message}</p> : null}
      {failure ?? localFailure ? (
        <ErrorNotice
          compact
          context="企查查登录状态检查失败"
          failure={(failure ?? localFailure)!}
        />
      ) : null}
      <div className="followed-companies-login-surface">
        <QccLoginSurface active={surfaceActive} zoom={zoom} />
      </div>
    </section>
  );
}

const LOGIN_CHECK_FAILURE: AppFailure = {
  action: "请重试。",
  code: "qcc_login_check_failed",
  diagnostic: null,
  message: "登录状态暂时无法检查。",
  retryable: true,
  status: null,
};

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
