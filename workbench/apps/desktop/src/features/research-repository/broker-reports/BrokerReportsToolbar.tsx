import { RefreshCw, Search, X } from "lucide-react";
import { useEffect, useState } from "react";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import type {
  BrokerReportPageStatus,
  BrokerReportsState,
} from "../../../state/research-repository/broker-reports/state";
import { BrokerReportsHistoryMenu } from "./BrokerReportsHistoryMenu";

export function BrokerReportsToolbar({
  failure,
  historyHasMore,
  historyReports,
  historyStatus,
  historyFailure,
  onClearSearch,
  onLoadHistory,
  onLoadMoreHistory,
  onOpenHistoryReport,
  onRefresh,
  onSearch,
  query,
  refreshing,
  status,
}: {
  failure: AppFailure | null;
  historyHasMore: boolean;
  historyReports: readonly BrokerReportResource[];
  historyStatus: BrokerReportsState["recentStatus"];
  historyFailure: AppFailure | null;
  onClearSearch(): void;
  onLoadHistory(): Promise<unknown> | unknown;
  onLoadMoreHistory(): Promise<unknown> | unknown;
  onOpenHistoryReport(reportId: string): void;
  onRefresh(): void;
  onSearch(query: string): void;
  query: string;
  refreshing: boolean;
  status: BrokerReportPageStatus;
}) {
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);

  return (
    <div className="broker-reports-toolbar">
      <form
        className="broker-reports-search"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = draft.trim();
          if (trimmed) onSearch(trimmed);
          else onClearSearch();
        }}
        role="search"
      >
        <Search aria-hidden="true" size={16} />
        <input
          aria-label="搜索券商研报"
          onChange={(event) => setDraft(event.currentTarget.value)}
          placeholder="搜索标题、券商、作者、行业或证券"
          type="search"
          value={draft}
        />
        {query ? (
          <button aria-label="清除搜索" onClick={onClearSearch} type="button">
            <X aria-hidden="true" size={15} />
          </button>
        ) : null}
        <button type="submit">搜索</button>
      </form>
      <div className="broker-reports-toolbar-actions">
        <button
          aria-label="同步最新研报"
          className="broker-reports-refresh"
          disabled={refreshing}
          onClick={onRefresh}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
          {refreshing ? "同步中" : "同步"}
        </button>
        <span
          aria-label="券商研报状态"
          className={`broker-reports-service-status is-${status}`}
          role="status"
        >
          {statusLabel(status, failure?.code ?? null)}
        </span>
        <BrokerReportsHistoryMenu
          hasMore={historyHasMore}
          failure={historyFailure}
          onLoad={onLoadHistory}
          onLoadMore={onLoadMoreHistory}
          onOpen={onOpenHistoryReport}
          reports={historyReports}
          status={historyStatus}
        />
      </div>
    </div>
  );
}

function statusLabel(
  status: BrokerReportPageStatus,
  errorCode: string | null,
): string {
  if (status === "loading" || status === "idle") return "连接中";
  if (status === "offline") return "仅本机";
  if (status === "error") {
    return errorCode === "broker_reports_authentication_required"
      ? "登录失效"
      : "加载失败";
  }
  return "服务正常";
}
