// Boundary: Workbench Renderer broker-report workflow; composes list and reader views.

import { useRef } from "react";

import type { BrokerReportsState } from "../../../state/research-repository/broker-reports/state";
import {
  visibleBrokerReports,
  visibleBrokerReportsPage,
  visibleBrokerReportsScrollTop,
  visibleBrokerReportsWindow,
} from "../../../state/research-repository/broker-reports/state";
import { SkeletonList } from "../../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { BrokerReportList } from "./BrokerReportList";
import { BrokerReportsToolbar } from "./BrokerReportsToolbar";
import type { BrokerReportsPageActions } from "./binding";
import { BrokerReportReader } from "./reader/BrokerReportReader";
import type { PdfReaderPosition } from "./reader/PdfDocumentView";
import "./broker-reports.css";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

export function BrokerReportsPage({
  actions,
  state,
}: {
  actions: BrokerReportsPageActions;
  state: BrokerReportsState;
}) {
  const readerPositions = useRef(new Map<string, PdfReaderPosition>());
  const page = visibleBrokerReportsPage(state);
  const reports = visibleBrokerReports(state);
  const reportWindow = visibleBrokerReportsWindow(state);
  const activeReport = state.activeReportSnapshot
    ?? (state.activeReportId
      ? [...state.searchResults, ...state.history, ...state.recentlyRead]
          .find((report) => report.id === state.activeReportId)
      : undefined);
  if (state.mode === "reader") {
    return activeReport && state.activeLoadId ? (
      <BrokerReportReader
        downloadActivity={state.downloadByReport[activeReport.id]}
        initialPosition={readerPositions.current.get(activeReport.id)}
        onBack={actions.closeReader}
        onDownload={actions.download}
        onMarkRead={actions.markRead}
        onPositionChange={(position) => readerPositions.current.set(activeReport.id, position)}
        readFailure={state.readFailures[activeReport.id] ?? null}
        openProgress={
          state.openProgress?.reportId === activeReport.id
            && state.openProgress.loadId === state.activeLoadId
            ? {
              loaded: state.openProgress.receivedBytes,
              total: state.openProgress.totalBytes,
            }
            : null
        }
        report={activeReport}
        source={actions.contentSource(activeReport.id, state.activeLoadId)}
      />
    ) : (
      <div className="broker-report-reader-missing">
        <p role="alert">该研报已不在当前历史中</p>
        <button onClick={actions.closeReader} type="button">返回列表</button>
      </div>
    );
  }
  return (
    <div className="broker-reports-page">
      <BrokerReportsToolbar
        failure={page.failure ?? state.refreshFailure}
        historyHasMore={state.nextRecentCursor !== null}
        historyReports={state.recentlyRead}
        historyStatus={state.recentStatus}
        historyFailure={state.recentFailure}
        onClearSearch={actions.clearSearch}
        onLoadHistory={actions.loadRecent}
        onLoadMoreHistory={actions.loadMoreRecent}
        onOpenHistoryReport={actions.openReport}
        onRefresh={() => void (async () => actions.refresh())().catch(recordFailureHandler("broker-reports.refresh"))}
        onSearch={(query) => void (async () => actions.search(query))().catch(recordFailureHandler("broker-reports.search"))}
        query={state.query}
        refreshing={state.refreshStatus === "running"}
        status={state.refreshFailure ? state.historyPage.status : page.status}
      />
      {page.failure ? (
        <ErrorNotice
          compact
          context={reports.length > 0
            ? state.query
              ? "券商研报搜索失败，当前显示已缓存结果"
              : "券商研报加载失败，当前显示已缓存结果"
            : state.query
              ? "券商研报搜索失败"
              : "券商研报加载失败"}
          failure={page.failure}
        />
      ) : null}
      {state.refreshFailure ? (
        <ErrorNotice compact context="券商研报同步失败" failure={state.refreshFailure} />
      ) : null}
      {page.status === "loading" && reports.length === 0 ? (
        <SkeletonList className="broker-reports-skeleton" label="正在加载研报" rows={6} />
      ) : null}
      {page.status !== "loading" && reports.length === 0 ? (
        <p className="broker-reports-empty">{state.query ? "没有匹配的研报" : "暂无已获取研报"}</p>
      ) : null}
      {reports.length > 0 || reportWindow.discardedLeadingPages ? (
        <BrokerReportList
          hasMore={page.nextCursor !== null}
          loading={page.status === "loading"}
          onLoadMore={actions.loadMore}
          onOpen={actions.openReport}
          onReloadLatest={actions.reloadLatest}
          onScrollTopChange={actions.setScrollTop}
          reports={reports}
          scrollTop={visibleBrokerReportsScrollTop(state)}
          windowed={reportWindow.discardedLeadingPages}
        />
      ) : null}
    </div>
  );
}
