import { useLibrary } from "../../../library/LibraryContext";
// Boundary: Workbench Renderer followed-company list presentation and interactions only.

import { memo, type RefCallback, type RefObject, useCallback, useRef } from "react";

import type { CompanyResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import type { FollowedCompaniesRequestState } from "../../../../state/selected-channel/followed-companies/state";
import { useLoadMoreSentinel } from "../../../../ui/hooks/useLoadMoreSentinel";
import { writeTransferSource } from "../../../../platform/transfer-station-drag";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";
import { recordFailureHandler } from "../../../../platform/error-diagnostics";
import { useMeasuredVirtualList } from "../../../../ui/hooks/useMeasuredVirtualList";

export function FollowedCompanyList({
  companies,
  membershipActive,
  nextOffset,
  onLoadMore,
  onViewDetails,
  onUnfollow,
  read,
  scrollRootRef,
}: {
  companies: CompanyResource[];
  membershipActive: string | null;
  nextOffset: number | null;
  onLoadMore(): Promise<unknown> | unknown;
  onViewDetails(creditCode: string): void;
  onUnfollow(creditCode: string): Promise<unknown> | unknown;
  read: FollowedCompaniesRequestState;
  scrollRootRef: RefObject<HTMLElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef(false);
  const loadMore = useCallback(() => {
    if (loadingRef.current || read.status === "loading" || nextOffset === null) return;
    loadingRef.current = true;
    let result: Promise<unknown> | unknown;
    try {
      result = onLoadMore();
    } catch (error) {
      recordFailureHandler("followed-companies.list.load-more")(error);
      loadingRef.current = false;
      return;
    }
    void Promise.resolve(result)
      .catch(recordFailureHandler("followed-companies.list.load-more"))
      .finally(() => {
        loadingRef.current = false;
      });
  }, [nextOffset, onLoadMore, read.status]);

  const sentinelRef = useLoadMoreSentinel({
    enabled: nextOffset !== null
      && read.status !== "loading"
      && read.status !== "error",
    onFailure: recordFailureHandler("followed-companies.list.load-more"),
    onLoadMore: loadMore,
  });
  const virtual = useMeasuredVirtualList({
    enabled: true,
    estimateSize: 70,
    keys: companies.map((company) => company.unifiedSocialCreditCode),
    listRef,
    scrollRootRef,
  });

  return (
    <section aria-label="已关注企业" className="followed-companies-list-section">
      <header><h2>已关注企业</h2></header>
      {read.failure ? (
        <ErrorNotice compact context="企业列表读取失败" failure={read.failure} />
      ) : null}
      <div aria-busy={read.status === "loading"} className="followed-companies-list" ref={listRef}>
        {virtual.window.before > 0 ? <div aria-hidden="true" style={{ height: virtual.window.before }} /> : null}
        {companies.slice(virtual.window.start, virtual.window.end).map((item) => (
          <CompanyRow
            company={item}
            key={item.unifiedSocialCreditCode}
            measureRef={virtual.itemRef(item.unifiedSocialCreditCode)}
            membershipActive={membershipActive}
            onUnfollow={onUnfollow}
            onViewDetails={onViewDetails}
          />
        ))}
        {virtual.window.after > 0 ? <div aria-hidden="true" style={{ height: virtual.window.after }} /> : null}
        {read.status === "loading" && companies.length === 0 ? (
          <p className="followed-companies-empty" role="status">正在读取关注企业…</p>
        ) : null}
        {read.status !== "loading" && read.status !== "error" && companies.length === 0 ? (
          <p className="followed-companies-empty">还没有关注企业</p>
        ) : null}
      </div>
      {nextOffset !== null ? (
        <>
          <div aria-hidden="true" className="followed-companies-sentinel" ref={sentinelRef} />
          <button
            className="secondary-button followed-companies-load-more"
            disabled={read.status === "loading"}
            onClick={loadMore}
            type="button"
          >加载更多</button>
        </>
      ) : null}
    </section>
  );
}

function CompanyRowView({
  company,
  membershipActive,
  onUnfollow,
  onViewDetails,
  measureRef,
}: {
  company: CompanyResource;
  membershipActive: string | null;
  onUnfollow(creditCode: string): Promise<unknown> | unknown;
  onViewDetails(creditCode: string): void;
  measureRef?: RefCallback<HTMLElement>;
}) {
  const library = useLibrary();
  const rowIntent = `unfollow:${company.unifiedSocialCreditCode}`;
  const pending = membershipActive !== null;
  return (
    <article
      className="followed-company-row"
      draggable
      onContextMenu={(event) => library?.openSourceMenu(event, { kind: "followedCompany", unifiedSocialCreditCode: company.unifiedSocialCreditCode }, () => onViewDetails(company.unifiedSocialCreditCode))}
      ref={measureRef}
      onDragStart={(event) => writeTransferSource(
        event.dataTransfer,
        {
          kind: "followedCompany",
          unifiedSocialCreditCode: company.unifiedSocialCreditCode,
        },
        { title: company.name, sourceLabel: "关注企业" },
      )}
    >
      <div className="followed-company-main">
        <strong>{company.name}</strong>
        <span>{company.status ?? "状态未知"}</span>
      </div>
      <time dateTime={new Date(company.updatedAtMs).toISOString()}>
        {formatTimestamp(company.updatedAtMs)}
      </time>
      <div className="followed-company-row-actions">
        <button
          aria-label={`查看详情 ${company.name}`}
          className="secondary-button compact"
          onClick={() => onViewDetails(company.unifiedSocialCreditCode)}
          type="button"
        >查看详情</button>
        <button
          aria-label={`取消关注 ${company.name}`}
          className="secondary-button compact"
          disabled={pending}
          onClick={() => void (async () => onUnfollow(company.unifiedSocialCreditCode))().catch(recordFailureHandler("followed-companies.unfollow"))}
          type="button"
        >{membershipActive === rowIntent ? "取消中…" : "取消关注"}</button>
      </div>
    </article>
  );
}

const CompanyRow = memo(CompanyRowView);

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(timestamp));
}
