import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type { FollowedCompaniesState } from "../../../state/selected-channel/followed-companies/state";
import type { FollowedCompaniesActions } from "../../../state/selected-channel/followed-companies/binding";
import { FollowedCompanyReader } from "./detail/FollowedCompanyReader";
import { FollowedCompaniesLogin } from "./FollowedCompaniesLogin";
import { FollowedCompaniesAddDrawer } from "./list/FollowedCompaniesAddDrawer";
import { FollowedCompaniesDashboard } from "./list/FollowedCompaniesDashboard";
import { VerificationBanner } from "./verification/VerificationBanner";
import { VerificationView } from "./verification/VerificationView";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import "./followed-companies.css";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";

export function FollowedCompaniesPage({
  active,
  actions,
  channel,
  onRetry,
}: {
  active: boolean;
  actions: FollowedCompaniesActions;
  channel: FollowedCompaniesState;
  onRetry?: () => void;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [preparingLogin, setPreparingLogin] = useState(false);
  const [detailCreditCode, setDetailCreditCode] = useState<string | null>(null);
  const [detailFallback, setDetailFallback] = useState<AppFailure | null>(null);
  const [verificationOpen, setVerificationOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  const openingDetail = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const prepareRef = useRef<Promise<unknown> | null>(null);
  const leaseActiveRef = useRef(false);
  const finishRef = useRef<Promise<void> | null>(null);
  const finishLoginRef = useRef(actions.finishLogin);
  finishLoginRef.current = actions.finishLogin;
  const closeLogin = useCallback(() => setLoginOpen(false), []);
  const releaseLoginLease = useCallback(() => {
    if (!leaseActiveRef.current) return Promise.resolve();
    if (finishRef.current) return finishRef.current;
    let request: Promise<unknown>;
    try {
      request = (async () => finishLoginRef.current())();
    } catch (error) {
      recordFailure("followed-companies.login.release", error);
      request = Promise.resolve();
    }
    const operation = request.catch(recordFailureHandler("followed-companies.login.release")).then(() => {
      leaseActiveRef.current = false;
    });
    finishRef.current = operation;
    return operation;
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingPrepare = prepareRef.current;
      if (!pendingPrepare) {
        void releaseLoginLease();
      }
    };
  }, [releaseLoginLease]);
  const openLogin = async () => {
    if (preparingLogin || loginOpen || prepareRef.current) return;
    setPreparingLogin(true);
    finishRef.current = null;
    const operation = (async () => actions.prepareLogin())();
    prepareRef.current = operation;
    try {
      await operation;
      leaseActiveRef.current = true;
      if (mountedRef.current) setLoginOpen(true);
      else void releaseLoginLease();
    } catch (error) {
      recordFailure("followed-companies.login.prepare", error);
    } finally {
      if (prepareRef.current === operation) prepareRef.current = null;
      if (mountedRef.current) setPreparingLogin(false);
    }
  };
  const qccGateBusy = channel.reads.login.status === "loading"
    || preparingLogin
    || loginOpen
    || addOpen
    || Object.values(channel.mutations).some((mutation) => mutation.active !== null);
  const openDetail = useCallback((creditCode: string) => {
    listScrollTop.current = scrollRef.current?.scrollTop ?? 0;
    openingDetail.current = creditCode;
    setDetailFallback(null);
    setDetailCreditCode(creditCode);
    void (async () => actions.loadCompany(creditCode))().catch((error) => {
      recordFailure("followed-companies.detail.load", error);
      if (openingDetail.current !== creditCode) return;
      openingDetail.current = null;
      setDetailCreditCode(null);
      setDetailFallback(toAppFailure(error, FOLLOWED_DETAIL_FAILURE));
    });
  }, [actions]);
  const closeDetail = useCallback(() => {
    openingDetail.current = null;
    setDetailCreditCode(null);
  }, []);
  useLayoutEffect(() => {
    if (detailCreditCode === null && scrollRef.current) {
      scrollRef.current.scrollTop = listScrollTop.current;
    }
  }, [detailCreditCode]);
  const waitingRunId = channel.updateStatus.status === "waitingForUser"
    ? channel.updateStatus.runId
    : null;
  const sharedUnavailable = [
    detailFallback,
    channel.reads.overview.failure,
    channel.reads.companies.failure,
    channel.reads.events.failure,
    channel.reads.detail.failure,
    channel.reads.login.failure,
    channel.reads.updateStatus.failure,
    ...Object.values(channel.reads.moduleRows).map((read) => read.failure),
    ...Object.values(channel.mutations).map((mutation) => mutation.failure),
  ].find((failure) => failure?.code === "followed_companies_unavailable") ?? null;
  const visibleChannel = sharedUnavailable
    ? suppressCapabilityUnavailable(channel)
    : channel;
  const retry = onRetry ?? (() => void (async () => actions.load())()
    .catch(recordFailureHandler("followed-companies.load")));
  useEffect(() => {
    if (waitingRunId === null) setVerificationOpen(false);
  }, [waitingRunId]);
  return (
    <div className="followed-companies-page">
      <div className="followed-companies-scroll" ref={scrollRef}>
        {sharedUnavailable ? (
          <div className="followed-companies-inline-error">
            <ErrorNotice compact context="关注企业暂时不可用" failure={sharedUnavailable} />
            <button
              aria-label="重新加载关注企业"
              className="secondary-button compact"
              onClick={retry}
              type="button"
            >
              重新加载
            </button>
          </div>
        ) : null}
        {verificationOpen && waitingRunId ? (
          <VerificationView
            active={active}
            onClose={() => setVerificationOpen(false)}
            resumeUpdate={actions.resumeUpdate}
            runId={waitingRunId}
            failure={visibleChannel.mutations.update.failure}
          />
        ) : (
          <>
            {waitingRunId ? (
              <VerificationBanner onOpen={() => setVerificationOpen(true)} />
            ) : null}
            {detailCreditCode ? (
              <FollowedCompanyReader
                creditCode={detailCreditCode}
                detail={visibleChannel.selectedCompany}
                detailRead={visibleChannel.reads.detail}
                loadModuleRows={actions.loadModuleRows}
                moduleNextOffsets={visibleChannel.moduleNextOffsets}
                moduleReads={visibleChannel.reads.moduleRows}
                moduleRows={visibleChannel.moduleRows}
                onBack={closeDetail}
                selectedCreditCode={visibleChannel.selectedCreditCode}
              />
            ) : (
              <FollowedCompaniesDashboard
                actions={actions}
                channel={visibleChannel}
                detailFailure={visibleChannel.reads.detail.failure
                  ?? (detailFallback?.code === "followed_companies_unavailable" ? null : detailFallback)}
                onAdd={() => setAddOpen(true)}
                onLogin={() => void openLogin()}
                onOpenDetail={openDetail}
                onRetry={retry}
                preparingLogin={preparingLogin}
                qccGateBusy={qccGateBusy}
                suppressLoginFailure={loginOpen}
                scrollRootRef={scrollRef}
              />
            )}
          </>
        )}
      </div>
      <FollowedCompaniesAddDrawer
        confirm={actions.confirm}
        onClose={() => setAddOpen(false)}
        open={addOpen}
        search={actions.search}
        searchFailure={visibleChannel.mutations.search.failure}
        confirmFailure={visibleChannel.mutations.follow.failure}
      />
      {loginOpen ? (
        <FollowedCompaniesLogin
          active={active}
          checkLogin={actions.checkLogin}
          finishLogin={releaseLoginLease}
          failure={visibleChannel.reads.login.failure}
          onClosed={closeLogin}
        />
      ) : null}
    </div>
  );
}

const FOLLOWED_DETAIL_FAILURE: AppFailure = {
  action: "请返回企业列表后重试。",
  code: "followed_company_detail_failed",
  diagnostic: null,
  message: "企业详情暂时无法读取。",
  retryable: true,
  status: null,
};

function suppressCapabilityUnavailable(
  channel: FollowedCompaniesState,
): FollowedCompaniesState {
  const suppress = <T extends { failure: AppFailure | null }>(state: T): T => (
    state.failure?.code === "followed_companies_unavailable"
      ? { ...state, failure: null }
      : state
  );
  return {
    ...channel,
    reads: {
      overview: suppress(channel.reads.overview),
      companies: suppress(channel.reads.companies),
      events: suppress(channel.reads.events),
      detail: suppress(channel.reads.detail),
      login: suppress(channel.reads.login),
      updateStatus: suppress(channel.reads.updateStatus),
      moduleRows: Object.fromEntries(
        Object.entries(channel.reads.moduleRows).map(([module, read]) => [module, suppress(read)]),
      ) as FollowedCompaniesState["reads"]["moduleRows"],
    },
    mutations: {
      search: suppress(channel.mutations.search),
      follow: suppress(channel.mutations.follow),
      membership: suppress(channel.mutations.membership),
      update: suppress(channel.mutations.update),
    },
  };
}
