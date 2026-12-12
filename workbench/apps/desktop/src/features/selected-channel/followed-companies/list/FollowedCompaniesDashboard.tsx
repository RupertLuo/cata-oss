import type { RefObject } from "react";
import type { FollowedCompaniesState } from "../../../../state/selected-channel/followed-companies/state";
import type { AppFailure } from "../../../../local-backend/app-failure";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";
import type { FollowedCompaniesActions } from "../../../../state/selected-channel/followed-companies/binding";
import { FollowedCompaniesMetrics } from "./FollowedCompaniesMetrics";
import { FollowedCompaniesToolbar } from "./FollowedCompaniesToolbar";
import { FollowedCompanyEvents } from "./FollowedCompanyEvents";
import { FollowedCompanyList } from "./FollowedCompanyList";
import { recordFailureHandler } from "../../../../platform/error-diagnostics";

export function FollowedCompaniesDashboard({
  actions,
  channel,
  detailFailure,
  onAdd,
  onLogin,
  onOpenDetail,
  onRetry,
  preparingLogin,
  qccGateBusy,
  suppressLoginFailure = false,
  scrollRootRef,
}: {
  actions: FollowedCompaniesActions;
  channel: FollowedCompaniesState;
  detailFailure: AppFailure | null;
  onAdd(): void;
  onLogin(): void;
  onOpenDetail(creditCode: string): void;
  onRetry(): void;
  preparingLogin: boolean;
  qccGateBusy: boolean;
  suppressLoginFailure?: boolean;
  scrollRootRef: RefObject<HTMLElement | null>;
}) {
  const pageFailures = uniqueFailures([
    [
      "login",
      "企查查登录状态读取失败，本地数据仍可查看",
      suppressLoginFailure ? null : channel.reads.login.failure,
    ],
    ["update-status", "企查查更新状态读取失败，本地数据仍可查看", channel.reads.updateStatus.failure],
    ["detail", "企业详情读取失败，已返回企业列表", detailFailure],
    ["membership", "关注企业成员操作失败", channel.mutations.membership.failure],
    ["update", "关注企业更新操作失败", channel.mutations.update.failure],
  ]);
  const hasConnectionFailure = channel.reads.login.failure !== null
    || channel.reads.updateStatus.failure !== null;
  return (
    <main className="followed-companies-dashboard">
      <FollowedCompaniesToolbar
        lastUpdateAtMs={channel.overview?.lastUpdateAtMs ?? null}
        loginStatus={channel.loginStatus}
        mutationActive={qccGateBusy}
        onAdd={onAdd}
        onLogin={onLogin}
        onStartUpdate={() => void (async () => actions.startUpdate())().catch(recordFailureHandler("followed-companies.update.start"))}
        onStopUpdate={() => void (async () => actions.stopUpdate())().catch(recordFailureHandler("followed-companies.update.stop"))}
        updateStatus={channel.updateStatus}
      />
      {preparingLogin ? (
        <p className="followed-companies-notice" role="status">正在打开企查查登录…</p>
      ) : null}
      {pageFailures.map(([key, context, failure]) => (
        <div className="followed-companies-inline-error" key={key}>
          <ErrorNotice compact context={context} failure={failure} />
          {hasConnectionFailure && (key === "login" || key === "update-status") ? (
          <button
            aria-label="重新加载关注企业"
            className="secondary-button compact"
            onClick={onRetry}
            type="button"
          >
            重新加载
          </button>
          ) : null}
        </div>
      ))}
      <FollowedCompaniesMetrics overview={channel.overview} read={channel.reads.overview} />
      {channel.companiesCapped || channel.eventsCapped ? (
        <button
          className="secondary-button compact followed-companies-reload-latest"
          onClick={() => void (async () => actions.load())()
            .catch(recordFailureHandler("followed-companies.reload-latest"))}
          type="button"
        >重新加载最新企业数据</button>
      ) : null}
      <div className="followed-companies-columns">
        <FollowedCompanyList
          companies={channel.companies}
          membershipActive={channel.mutations.membership.active}
          nextOffset={channel.companyNextOffset}
          onLoadMore={actions.loadMoreCompanies}
          onUnfollow={actions.unfollow}
          onViewDetails={onOpenDetail}
          read={channel.reads.companies}
          scrollRootRef={scrollRootRef}
        />
        <FollowedCompanyEvents
          companies={channel.companies}
          events={channel.events}
          nextOffset={channel.eventNextOffset}
          onLoadMore={actions.loadMoreEvents}
          read={channel.reads.events}
          scrollRootRef={scrollRootRef}
        />
      </div>
    </main>
  );
}

function uniqueFailures(
  entries: Array<[string, string, AppFailure | null]>,
): Array<[string, string, AppFailure]> {
  const seen = new Set<string>();
  return entries.flatMap(([key, context, failure]) => {
    if (!failure) return [];
    const identity = JSON.stringify([
      key,
      failure.status,
      failure.code,
      failure.message,
      failure.action,
      failure.retryable,
      failure.diagnostic?.source,
      failure.diagnostic?.rawCode,
      failure.diagnostic?.rawMessage,
      failure.diagnostic?.rawAction,
    ]);
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [[key, context, failure]];
  });
}
