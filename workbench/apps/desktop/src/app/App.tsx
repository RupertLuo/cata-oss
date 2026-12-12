// Boundary: Workbench Renderer application boot; owns Local Backend startup and fatal presentation only.

import { useEffect, useState } from "react";

import type { DesktopLocalBackendBootstrap } from "../local-backend/contracts";
import { RailBrand } from "../features/brand/RailBrand";
import { LoadingView } from "../ui/components/feedback/Loading";
import {
  localBackendStartupStages,
  replaceLocalBackend as replaceDesktopLocalBackend,
  recoverLocalBackend as recoverDesktopLocalBackend,
  startLocalBackend as startDesktopLocalBackend,
  subscribeLocalBackendStartupProgress,
  type LocalBackendStartupProgress,
  type LocalBackendStartupStage,
} from "../platform/desktop-bootstrap";
import { connectLocalBackend, type WorkbenchSession } from "./session/connect-local-backend";
import {
  useWorkbenchSession,
  type WorkbenchSessionStartupReason,
} from "./session/use-workbench-session";
import { ConnectedApp } from "./ConnectedApp";

const connectCurrentLocalBackend = (
  bootstrap: DesktopLocalBackendBootstrap,
  isCurrent?: () => boolean,
) => connectLocalBackend(bootstrap, undefined, isCurrent);

export { connectLocalBackend, type WorkbenchSession } from "./session/connect-local-backend";
export { initialDraftThread, sendConnectedTurn } from "../features/conversation/binding";

export function App({
  connect = connectCurrentLocalBackend,
  replaceLocalBackend = replaceDesktopLocalBackend,
  recoverLocalBackend = recoverDesktopLocalBackend,
  startLocalBackend = startDesktopLocalBackend,
  subscribeStartupProgress = subscribeLocalBackendStartupProgress,
}: {
  connect?: (
    bootstrap: DesktopLocalBackendBootstrap,
    isCurrent?: () => boolean,
  ) => Promise<WorkbenchSession>;
  replaceLocalBackend?: () => Promise<DesktopLocalBackendBootstrap>;
  recoverLocalBackend?: () => Promise<DesktopLocalBackendBootstrap>;
  startLocalBackend?: () => Promise<DesktopLocalBackendBootstrap>;
  subscribeStartupProgress?: (callback: (progress: LocalBackendStartupProgress) => void) => () => void;
}) {
  const {
    failure,
    recover,
    recovery,
    replaceAfterAccount,
    retry,
    session,
    startup,
    startupReason,
  } = useWorkbenchSession({
    connect,
    replaceLocalBackend,
    recoverLocalBackend,
    startLocalBackend,
    subscribeProgress: subscribeStartupProgress,
  });

  if (failure) {
    const replacingAccount = startupReason === "accountReplacement";
    return (
      <main className="fatal-state">
        <div className="account-brand" aria-hidden="true">C</div>
        <h1>{replacingAccount ? "无法安全进入你的工作区" : "Cata 本地服务无法启动"}</h1>
        <p>{replacingAccount ? "账号工作区切换" : "初始化"}失败阶段：{startupStageLabel(failure.stage)}</p>
        <p className="fatal-state-diagnostic">{failure.message}</p>
        {failure.detail && <pre className="fatal-state-diagnostic">{failure.detail}</pre>}
        <button className="primary-button" onClick={retry} type="button">
          {replacingAccount ? "重试进入工作区" : "重试启动"}
        </button>
      </main>
    );
  }
  if (!session) {
    return <BootState startup={startup} startupReason={startupReason} />;
  }
  return <ConnectedApp
    key={session.store.getState().account.accountId ?? session.store.getState().account.user?.id ?? "signed-out"}
    onAccountEpochChange={replaceAfterAccount} onRecover={recover} recovery={recovery} session={session}
  />;
}

function BootState({
  startup,
  startupReason,
}: {
  startup: LocalBackendStartupProgress;
  startupReason: WorkbenchSessionStartupReason;
}) {
  const stages = localBackendStartupStages();
  const value = stages.indexOf(startup.stage) + 1;
  const replacingAccount = startupReason === "accountReplacement";
  const [elapsedMs, setElapsedMs] = useState(startup.elapsedMs);

  useEffect(() => {
    const observedAt = Date.now();
    setElapsedMs(startup.elapsedMs);
    if (startup.stage === "ready") return;
    const timer = window.setInterval(() => {
      setElapsedMs(startup.elapsedMs + Date.now() - observedAt);
    }, 100);
    return () => window.clearInterval(timer);
  }, [startup.elapsedMs, startup.sequence, startup.stage]);

  return (
    <div aria-label="Cata" className="catalyst-app startup-shell" role="application">
      <aside aria-label="主导航" className="navigation-rail">
        <div aria-hidden="true" className="rail-window-tools" />
        <RailBrand />
      </aside>
      <main className="shell-workspace">
        <LoadingView
          className="local-backend-startup-loading"
          detail={(
            <>
              <span className="local-backend-startup-message">
                {startupStageDescription(startup.stage, replacingAccount)}
              </span>
              <span className="local-backend-startup-progress">
                <progress
                  aria-label={replacingAccount
                    ? `账号工作区安全过渡底层进度：${startupStageLabel(startup.stage)}，第 ${value}/${stages.length} 步`
                    : "Cata 本地服务初始化进度"}
                  max={stages.length}
                  value={value}
                />
                <span>
                  第 {value}/{stages.length} 步 · {(elapsedMs / 1000).toFixed(1)} 秒
                </span>
              </span>
              {elapsedMs >= 30_000 ? (
                <span className="local-backend-startup-slow" role="status">
                  仍在处理中，请保持窗口打开。首次启动或首次登录后的工作区切换可能需要更长时间。
                </span>
              ) : null}
            </>
          )}
          label={replacingAccount
            ? `正在安全进入你的工作区：${startupStageLabel(startup.stage)}`
            : `正在初始化：${startupStageLabel(startup.stage)}`}
          variant="page"
        />
      </main>
    </div>
  );
}

function startupStageLabel(stage: LocalBackendStartupStage): string {
  return {
    localBackendProcessStarting: "启动本地服务",
    preparingData: "准备本地数据",
    agentRuntimeStarting: "启动本地智能服务",
    agentRuntimeHandshake: "连接本地智能服务",
    securitySetup: "准备 Windows 安全环境",
    accountSession: "读取账号状态",
    settings: "加载应用设置",
    meetingRecovery: "恢复会议数据",
    productModules: "初始化业务模块",
    transferRecovery: "恢复传输站任务",
    automations: "启动自动化服务",
    ready: "建立桌面连接",
  }[stage];
}

function startupStageDescription(
  stage: LocalBackendStartupStage,
  replacingAccount: boolean,
): string {
  if (replacingAccount && stage === "localBackendProcessStarting") {
    return "账号状态已更新，正在重新连接本地服务。";
  }
  return {
    localBackendProcessStarting: "正在启动本地服务。",
    preparingData: "正在准备本地数据和工作区。",
    agentRuntimeStarting: "正在启动本地智能服务。",
    agentRuntimeHandshake: "正在等待本地智能服务完成初始化。",
    securitySetup: "正在准备系统安全环境。",
    accountSession: "正在验证 Cata 账户会话。",
    settings: "正在加载应用设置。",
    meetingRecovery: "正在恢复会议数据。",
    productModules: "正在初始化业务模块。",
    transferRecovery: "正在恢复传输站任务。",
    automations: "正在启动自动化服务。",
    ready: "正在建立桌面连接。",
  }[stage];
}
