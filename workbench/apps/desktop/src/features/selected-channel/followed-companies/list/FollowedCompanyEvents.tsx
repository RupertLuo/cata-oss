import { type RefObject, useCallback, useMemo, useRef, useState } from "react";

import type { CompanyEventResource, CompanyResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import type { FollowedCompaniesRequestState } from "../../../../state/selected-channel/followed-companies/state";
import {
  CwSpinner,
  SkeletonList,
} from "../../../../ui/components/feedback/Loading";
import { useLoadMoreSentinel } from "../../../../ui/hooks/useLoadMoreSentinel";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";
import {
  FollowedCompanyEventDetail,
  type FollowedCompanyEventGroup,
} from "./FollowedCompanyEventDetail";
import { recordFailureHandler } from "../../../../platform/error-diagnostics";
import { useMeasuredVirtualList } from "../../../../ui/hooks/useMeasuredVirtualList";

export function FollowedCompanyEvents({
  companies,
  events,
  nextOffset,
  onLoadMore,
  read,
  scrollRootRef,
}: {
  companies: CompanyResource[];
  events: CompanyEventResource[];
  nextOffset: number | null;
  onLoadMore(): Promise<unknown> | unknown;
  read: FollowedCompaniesRequestState;
  scrollRootRef: RefObject<HTMLElement | null>;
}) {
  const names = useMemo(() => new Map(companies.map((item) => (
    [item.unifiedSocialCreditCode, item.name]
  ))), [companies]);
  const groups = useMemo(() => groupEvents(events, names), [events, names]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef(false);
  const loadMore = useCallback(() => {
    if (loadingRef.current || read.status === "loading" || nextOffset === null) return;
    loadingRef.current = true;
    let result: Promise<unknown> | unknown;
    try {
      result = onLoadMore();
    } catch (error) {
      recordFailureHandler("followed-companies.events.load-more")(error);
      loadingRef.current = false;
      return;
    }
    void Promise.resolve(result)
      .catch(recordFailureHandler("followed-companies.events.load-more"))
      .finally(() => {
        loadingRef.current = false;
      });
  }, [nextOffset, onLoadMore, read.status]);
  const sentinelRef = useLoadMoreSentinel({
    enabled: nextOffset !== null
      && read.status !== "loading"
      && read.status !== "error",
    onFailure: recordFailureHandler("followed-companies.events.load-more"),
    onLoadMore: loadMore,
  });
  const virtual = useMeasuredVirtualList({
    enabled: true,
    estimateSize: 72,
    keys: groups.map((group) => group.key),
    listRef,
    scrollRootRef,
  });

  return (
    <section aria-label="企业变化事件" className="followed-companies-list-section">
      <header><h2>变化事件</h2></header>
      {read.failure ? (
        <ErrorNotice compact context="企业事件读取失败" failure={read.failure} />
      ) : null}
      <div aria-busy={read.status === "loading"} className="followed-company-events" ref={listRef}>
        {virtual.window.before > 0 ? <div aria-hidden="true" style={{ height: virtual.window.before }} /> : null}
        {groups.slice(virtual.window.start, virtual.window.end).map((group) => (
          <FollowedCompanyEventDetail
            expanded={expandedGroups.has(group.key)}
            group={group}
            key={group.key}
            measureRef={virtual.itemRef(group.key)}
            onToggle={() => setExpandedGroups((current) => {
              const next = new Set(current);
              if (next.has(group.key)) next.delete(group.key);
              else next.add(group.key);
              return next;
            })}
          />
        ))}
        {virtual.window.after > 0 ? <div aria-hidden="true" style={{ height: virtual.window.after }} /> : null}
        {read.status === "loading" && groups.length === 0 ? (
          <SkeletonList label="正在读取变化事件" rows={4} />
        ) : null}
        {read.status !== "loading" && read.status !== "error" && groups.length === 0 ? (
          <p className="followed-companies-empty">暂无变化事件</p>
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
          >{read.status === "loading" ? <><CwSpinner size={12} />加载更多</> : "加载更多"}</button>
        </>
      ) : null}
    </section>
  );
}

function groupEvents(
  events: CompanyEventResource[],
  names: Map<string, string>,
): FollowedCompanyEventGroup[] {
  const groups = new Map<string, FollowedCompanyEventGroup>();
  for (const event of events) {
    if (event.module === "peerAnalysis") continue;
    const key = `${event.unifiedSocialCreditCode}\u001f${event.module}\u001f${event.runId}`;
    const current = groups.get(key);
    if (current) {
      current.events.push(event);
    } else {
      groups.set(key, {
        key,
        companyName: names.get(event.unifiedSocialCreditCode) ?? event.unifiedSocialCreditCode,
        module: event.module,
        runId: event.runId,
        events: [event],
      });
    }
  }
  return [...groups.values()];
}
