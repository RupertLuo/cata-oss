import { useCallback, useLayoutEffect, useRef } from "react";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import { CwSpinner } from "../../../ui/components/feedback/Loading";
import { useLoadMoreSentinel } from "../../../ui/hooks/useLoadMoreSentinel";
import { useMeasuredVirtualList } from "../../../ui/hooks/useMeasuredVirtualList";
import { BrokerReportRow } from "./BrokerReportRow";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

export function BrokerReportList({
  hasMore,
  loading,
  onLoadMore,
  onOpen,
  onReloadLatest,
  onScrollTopChange,
  reports,
  scrollTop,
  windowed,
}: {
  hasMore: boolean;
  loading: boolean;
  onLoadMore(): Promise<unknown> | unknown;
  onOpen(reportId: string): void;
  onReloadLatest(): Promise<unknown> | unknown;
  onScrollTopChange(scrollTop: number): void;
  reports: BrokerReportResource[];
  scrollTop: number;
  windowed: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const loadingMore = useRef(false);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = scrollTop;
  }, [scrollTop]);
  const loadMore = useCallback(() => {
    if (!hasMore || loading || loadingMore.current) return;
    loadingMore.current = true;
    let result: Promise<unknown> | unknown;
    try {
      result = onLoadMore();
    } catch (error) {
      recordFailureHandler("broker-reports.load-more")(error);
      loadingMore.current = false;
      return;
    }
    void Promise.resolve(result)
      .catch(recordFailureHandler("broker-reports.load-more"))
      .finally(() => {
        loadingMore.current = false;
      });
  }, [hasMore, loading, onLoadMore]);
  const reloadLatest = useCallback(() => {
    void (async () => onReloadLatest())()
      .catch(recordFailureHandler("broker-reports.reload-latest"));
  }, [onReloadLatest]);
  const sentinel = useLoadMoreSentinel({
    enabled: hasMore && !loading,
    onFailure: recordFailureHandler("broker-reports.load-more"),
    onLoadMore: loadMore,
    rootRef: viewport,
  });
  const virtual = useMeasuredVirtualList({
    enabled: reports.length >= 50,
    estimateSize: 76,
    keys: reports.map((report) => report.id),
    listRef: list,
    overscan: 4,
    scrollRootRef: viewport,
  });
  const visibleReports = reports.slice(virtual.window.start, virtual.window.end);

  return (
    <div
      className="broker-report-list-viewport"
      onScroll={(event) => onScrollTopChange(event.currentTarget.scrollTop)}
      ref={viewport}
    >
      <ul aria-label="券商研报列表" className="broker-report-list" ref={list}>
        {virtual.window.before > 0 ? (
          <li aria-hidden="true" className="broker-report-list-spacer" style={{ height: virtual.window.before }} />
        ) : null}
        {visibleReports.map((report) => (
          <BrokerReportRow
            key={report.id}
            onOpen={() => onOpen(report.id)}
            report={report}
            rowRef={virtual.itemRef(report.id)}
          />
        ))}
        {virtual.window.after > 0 ? (
          <li aria-hidden="true" className="broker-report-list-spacer" style={{ height: virtual.window.after }} />
        ) : null}
      </ul>
      {hasMore || windowed ? (
        <div className="broker-reports-pagination">
          {hasMore ? (
            <>
              <div aria-hidden="true" className="broker-reports-sentinel" ref={sentinel} />
              <button disabled={loading} onClick={loadMore} type="button">
                {loading ? <><CwSpinner size={13} />加载中</> : "加载更早研报"}
              </button>
            </>
          ) : null}
          {windowed ? <button onClick={reloadLatest} type="button">回到最新一页</button> : null}
        </div>
      ) : null}
    </div>
  );
}
