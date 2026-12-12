import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  accountAuthorityIdentity,
  decodeAccountSnapshot,
  type DesktopLocalBackendBootstrap,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { WorkbenchSession } from "./connect-local-backend";
import { recordBestEffortFailure, recordFailure } from "../../platform/error-diagnostics";
import {
  INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS,
  subscribeLocalBackendStartupProgress,
  type LocalBackendStartupProgress,
  type ServiceRecoveryState,
} from "../../platform/desktop-bootstrap";

export interface LocalBackendStartupFailure {
  stage: LocalBackendStartupProgress["stage"];
  message: string;
  /** Support-facing cause, so a blocked start can be diagnosed without the customer's machine. */
  detail: string | null;
}

export type WorkbenchSessionStartupReason = "initial" | "accountReplacement";

export interface WorkbenchSessionController {
  fatal: boolean;
  failure: LocalBackendStartupFailure | null;
  session: WorkbenchSession | null;
  startup: LocalBackendStartupProgress;
  startupReason: WorkbenchSessionStartupReason;
  recovery: ServiceRecoveryState;
  recover(): Promise<void>;
  replaceAfterAccount<T>(operation: () => Promise<T>): Promise<void>;
  retry(): void;
}

export function useWorkbenchSession({
  connect,
  replaceLocalBackend,
  recoverLocalBackend = replaceLocalBackend,
  startLocalBackend,
  subscribeProgress = subscribeLocalBackendStartupProgress,
}: {
  connect(
    bootstrap: DesktopLocalBackendBootstrap,
    isCurrent?: () => boolean,
  ): Promise<WorkbenchSession>;
  replaceLocalBackend(): Promise<DesktopLocalBackendBootstrap>;
  recoverLocalBackend?(): Promise<DesktopLocalBackendBootstrap>;
  startLocalBackend(): Promise<DesktopLocalBackendBootstrap>;
  subscribeProgress?(callback: (progress: LocalBackendStartupProgress) => void): () => void;
}): WorkbenchSessionController {
  const [recovery, setRecovery] = useState<ServiceRecoveryState>({ phase: "idle", revision: 0, message: null });
  const [session, setSession] = useState<WorkbenchSession | null>(null);
  const [failure, setFailure] = useState<LocalBackendStartupFailure | null>(null);
  const [startup, setStartup] = useState(INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS);
  const [startupReason, setStartupReason] = useState<WorkbenchSessionStartupReason>("initial");
  const [retryRevision, setRetryRevision] = useState(0);
  const startupRef = useRef(INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS);
  const mountedRef = useRef(false);
  const generationRef = useRef(0);
  const sessionRef = useRef<WorkbenchSession | null>(null);
  const pendingLegacyHistoryNoticeRef = useRef<string | null>(null);
  const accountBoundaryRef = useRef<Promise<void> | null>(null);
  const disconnectedSessionsRef = useRef(new WeakSet<WorkbenchSession>());
  const disconnectSession = useCallback((candidate: WorkbenchSession | null) => {
    if (!candidate || disconnectedSessionsRef.current.has(candidate)) return;
    disconnectedSessionsRef.current.add(candidate);
    candidate.disconnect();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const generation = ++generationRef.current;
    const unsubscribeProgress = subscribeProgress((progress) => {
      startupRef.current = progress;
      if (mountedRef.current) setStartup(progress);
    });
    const isCurrent = () => mountedRef.current && generation === generationRef.current;
    void (async () => {
      try {
        const bootstrap = await startLocalBackend();
        if (!isCurrent()) return;
        const session = await connect(bootstrap, isCurrent);
        if (!isCurrent()) {
          disconnectSession(session);
          return;
        }
        if (startupRef.current.stage === "ready") await yieldForReadyCommit();
        if (!isCurrent()) {
          disconnectSession(session);
          return;
        }
        sessionRef.current = session;
        applyPendingLegacyHistoryNotice(session, pendingLegacyHistoryNoticeRef);
        setSession(session);
      } catch (error) {
        if (isCurrent()) {
          recordFailure("local-backend.session.start", error);
          setFailure({
            stage: startupRef.current.stage,
            message: startupFailureMessage(error, startupRef.current.stage),
            detail: startupFailureDetail(error),
          });
        } else {
          // error-policy: best-effort stale session failure cannot replace the current generation
          recordBestEffortFailure("local-backend.session.stale", error);
        }
      }
    })();
    return () => {
      mountedRef.current = false;
      unsubscribeProgress();
      generationRef.current += 1;
      disconnectSession(sessionRef.current);
      sessionRef.current = null;
    };
  }, [connect, disconnectSession, retryRevision, startLocalBackend, subscribeProgress]);

  const retry = useCallback(() => {
    setFailure(null);
    setSession(null);
    startupRef.current = INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS;
    setStartup(INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS);
    setRetryRevision((revision) => revision + 1);
  }, []);

  const recover = useCallback((): Promise<void> => {
    if (accountBoundaryRef.current) return accountBoundaryRef.current;
    const previous = sessionRef.current;
    if (!previous || !mountedRef.current) return Promise.resolve();
    const snapshot = previous.store.getState();
    const generation = ++generationRef.current;
    const isCurrent = () => mountedRef.current && generation === generationRef.current;
    disconnectSession(previous);
    setRecovery((state) => ({ phase: "recovering", revision: state.revision + 1, message: null }));
    const execution = (async () => {
      let replacement: WorkbenchSession | null = null;
      try {
        const bootstrap = await recoverLocalBackend();
        if (!isCurrent()) return;
        replacement = await connect(bootstrap, isCurrent);
        if (!isCurrent()) { disconnectSession(replacement); return; }
        const current = replacement.store.getState();
        if (current.rootState === "degraded") throw new Error("执行服务仍不可用，请再次恢复或重启应用。");
        const owner = snapshot.account.accountId ?? snapshot.account.user?.id;
        const sameOwner = owner !== undefined && current.account.authenticated
          && owner === (current.account.accountId ?? current.account.user?.id);
        if (sameOwner) {
          // Restore local selections only; authoritative data and mutation state come from hydrate.
          const activeProjectId = snapshot.activeProjectId && current.projects[snapshot.activeProjectId]
            ? snapshot.activeProjectId : null;
          const draftPlacement = snapshot.draftPlacement;
          replacement.store.setState({
            activeProjectId,
            draftPlacement: draftPlacement?.type === "projectRoot" && !current.projects[draftPlacement.projectId]
              ? null : draftPlacement,
          });
          if (snapshot.activeThreadId && current.threads[snapshot.activeThreadId]) {
            replacement.commands.selectThread(snapshot.activeThreadId);
            await replacement.commands.openThread(snapshot.activeThreadId);
          }
        }
        if (!isCurrent()) { disconnectSession(replacement); return; }
        sessionRef.current = replacement;
        setSession(replacement);
        setRecovery((state) => ({ ...state, phase: "recovered", message: null }));
      } catch (error) {
        disconnectSession(replacement);
        if (!isCurrent()) return;
        recordFailure("local-backend.session.recover", error);
        setRecovery((state) => ({ ...state, phase: "failed", message: startupFailureMessage(error, startupRef.current.stage) }));
      }
    })();
    const boundary = execution.finally(() => {
      if (accountBoundaryRef.current === boundary) accountBoundaryRef.current = null;
    });
    accountBoundaryRef.current = boundary;
    return boundary;
  }, [connect, disconnectSession, recoverLocalBackend]);

  const replaceAfterAccount = useCallback(<T,>(
    operation: () => Promise<T>,
  ): Promise<void> => {
    if (accountBoundaryRef.current) return accountBoundaryRef.current;
    const previous = sessionRef.current;
    const operationGeneration = generationRef.current;
    const execution = (async () => {
      let result: unknown;
      try {
        result = await operation();
      } catch (error) {
        if (!isProductAccountRestartRequired(error)) throw error;
      }
      const recoveredAuthority = recoveredLegacyHistoryAuthority(result);
      if (
        mountedRef.current
        && generationRef.current === operationGeneration
        && sessionRef.current === previous
        && recoveredAuthority !== null
      ) {
        pendingLegacyHistoryNoticeRef.current = recoveredAuthority;
      }

      disconnectSession(previous);
      if (sessionRef.current !== previous) disconnectSession(sessionRef.current);
      sessionRef.current = null;
      const generation = ++generationRef.current;
      if (mountedRef.current) {
        setRecovery({ phase: "idle", revision: 0, message: null });
        setStartupReason("accountReplacement");
        setSession(null);
        setFailure(null);
        startupRef.current = INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS;
        setStartup(INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS);
      }

      try {
        const bootstrap = await replaceLocalBackend();
        if (!mountedRef.current || generation !== generationRef.current) return;
        const isCurrent = () => mountedRef.current && generation === generationRef.current;
        const session = await connect(bootstrap, isCurrent);
        if (!mountedRef.current || generation !== generationRef.current) {
          disconnectSession(session);
          return;
        }
        sessionRef.current = session;
        applyPendingLegacyHistoryNotice(session, pendingLegacyHistoryNoticeRef);
        setSession(session);
      } catch (error) {
        if (mountedRef.current && generation === generationRef.current) {
          setFailure({
            stage: startupRef.current.stage,
            message: startupFailureMessage(error, startupRef.current.stage),
            detail: startupFailureDetail(error),
          });
          throw error;
        } else {
          // error-policy: best-effort stale replacement failure cannot replace the current account
          recordBestEffortFailure("local-backend.account.replace.stale", error);
        }
      }
    })();
    const boundary = execution.finally(() => {
      if (accountBoundaryRef.current === boundary) accountBoundaryRef.current = null;
    });
    accountBoundaryRef.current = boundary;
    return boundary;
  }, [connect, disconnectSession, replaceLocalBackend]);

  return {
    recovery,
    recover,
    failure,
    fatal: failure !== null,
    replaceAfterAccount,
    retry,
    session,
    startup,
    startupReason,
  };
}

function isProductAccountRestartRequired(error: unknown): boolean {
  return error instanceof LocalApiError
    && error.code === "product_account_restart_required";
}

function yieldForReadyCommit(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 250));
}

function applyPendingLegacyHistoryNotice(
  session: WorkbenchSession,
  pending: { current: string | null },
): void {
  const expectedAuthority = pending.current;
  if (expectedAuthority === null) return;
  pending.current = null;
  try {
    const account = decodeAccountSnapshot(session.store.getState().account);
    if (accountAuthorityIdentity(account) === expectedAuthority) {
      session.store.setState({ legacyHistoryNotice: true });
    }
  } catch (error) {
    // Malformed hydrated state discards the pending notice instead of publishing it.
    recordFailure("local-backend.legacy-history-notice.decode", error, "warn");
  }
}

function recoveredLegacyHistoryAuthority(value: unknown): string | null {
  try {
    const account = decodeAccountSnapshot(value);
    const ownerId = account.accountId ?? account.user?.id;
    return account.legacyHistoryRecovered === true
      && account.authenticated
      && account.access === "active"
      && account.authoritySource === "live"
      && ownerId !== undefined
      ? accountAuthorityIdentity(account)
      : null;
  } catch {
    return null;
  }
}

/** Projects the cause into a bounded support code. Raw internals stay in diagnostics only, so a
 *  blocked start can be routed to the right owner without exposing them to the customer. */
function startupFailureDetail(error: unknown): string | null {
  return error instanceof LocalApiError ? `错误代码：${error.code}` : null;
}

function startupFailureMessage(
  error: unknown,
  stage: LocalBackendStartupProgress["stage"],
): string {
  void error;
  switch (stage) {
    case "preparingData":
      return "Cata 数据准备未完成。请检查数据目录或存储设备后重试。";
    case "agentRuntimeStarting":
    case "agentRuntimeHandshake":
      return "智能服务未能启动。请重试；如持续发生，请重启 Cata。";
    case "securitySetup":
      return "安全环境准备未完成。请重启 Cata 后重试。";
    case "accountSession":
      return "账户会话未能恢复。请检查网络后重试；如持续发生，请重新登录。";
    case "settings":
      return "设置未能加载。请重试；如持续发生，请重启 Cata。";
    case "meetingRecovery":
      return "会议数据恢复未完成。请重启 Cata 后重试。";
    case "productModules":
    case "transferRecovery":
    case "automations":
      return "工作区恢复未完成。请重试；如持续发生，请重启 Cata。";
    case "localBackendProcessStarting":
    case "ready":
      return "本地服务未能完成启动。请重试；如持续发生，请重启 Cata 后联系支持。";
  }
}
