// Boundary: Workbench Renderer broker-report reading-history popover only.

import { Clock3, FileText } from "lucide-react";
import { useRef, useState } from "react";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import { CatalystPopover } from "../../../ui/components/popover/CatalystPopover";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

export interface BrokerReportsHistoryMenuProps {
  reports: readonly BrokerReportResource[];
  status: "idle" | "loading" | "ready" | "error";
  hasMore: boolean;
  failure?: AppFailure | null;
  onLoad(): Promise<unknown> | unknown;
  onLoadMore(): Promise<unknown> | unknown;
  onOpen(reportId: string): void;
}

const readTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function BrokerReportsHistoryMenu({
  reports,
  status,
  hasMore,
  failure = null,
  onLoad,
  onLoadMore,
  onOpen,
}: BrokerReportsHistoryMenuProps) {
  const [open, setOpen] = useState(false);
  const loaded = useRef(false);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next && !loaded.current) {
      loaded.current = true;
      void (async () => onLoad())().catch(recordFailureHandler("broker-reports.history.load"));
    }
  };

  return (
    <CatalystPopover.Root onOpenChange={changeOpen} open={open}>
      <div className="broker-reports-history">
      <CatalystPopover.Trigger
        aria-expanded={open}
        aria-label="阅读历史"
        className="broker-reports-history-trigger"
      >
        <Clock3 aria-hidden="true" size={16} />
        阅读历史
      </CatalystPopover.Trigger>
      <CatalystPopover.Portal>
        <CatalystPopover.Positioner align="end" sideOffset={8}>
          <CatalystPopover.Popup className="broker-reports-history-popover">
          <CatalystPopover.Title
            className="broker-reports-history-title"
            render={<strong />}
          >
            阅读历史
          </CatalystPopover.Title>
          {status === "loading" && reports.length === 0 ? (
            <p className="broker-reports-history-message" role="status">正在加载…</p>
          ) : null}
          {failure ? (
            <div className="broker-reports-history-message">
              <ErrorNotice compact context="阅读历史加载失败" failure={failure} />
              <button
                aria-label="重新加载阅读历史"
                onClick={() => void (async () => onLoad())().catch(recordFailureHandler("broker-reports.history.load"))}
                type="button"
              >
                重试
              </button>
            </div>
          ) : null}
          {status !== "loading" && status !== "error" && reports.length === 0 ? (
            <p className="broker-reports-history-message">暂无阅读历史</p>
          ) : null}
          {reports.length > 0 ? (
            <ul className="broker-reports-history-list">
              {reports.map((report) => (
                <li key={report.id}>
                  <button
                    aria-label={`打开历史研报：${report.title}`}
                    onClick={() => {
                      setOpen(false);
                      onOpen(report.id);
                    }}
                    type="button"
                  >
                    <FileText aria-hidden="true" size={16} />
                    <span>
                      <strong>{report.title}</strong>
                      <small>
                        {report.institution ?? "未知券商"}
                        {" · "}
                        {formatReadTime(report.lastReadAtMs ?? report.readAtMs)}
                      </small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {reports.length > 0 && status === "error" && hasMore ? (
            <button
              aria-label="重试加载更多阅读历史"
              className="broker-reports-history-more"
              onClick={() => void (async () => onLoadMore())().catch(recordFailureHandler("broker-reports.history.load-more"))}
              type="button"
            >
              重试加载更多
            </button>
          ) : reports.length > 0 && hasMore ? (
            <button
              aria-label="加载更多阅读历史"
              className="broker-reports-history-more"
              disabled={status === "loading"}
              onClick={() => void (async () => onLoadMore())().catch(recordFailureHandler("broker-reports.history.load-more"))}
              type="button"
            >
              {status === "loading" ? "加载中…" : "加载更多"}
            </button>
          ) : reports.length > 0 ? (
            <p className="broker-reports-history-complete">已加载全部</p>
          ) : null}
          </CatalystPopover.Popup>
        </CatalystPopover.Positioner>
      </CatalystPopover.Portal>
    </div>
    </CatalystPopover.Root>
  );
}

function formatReadTime(value: number | null): string {
  return value === null ? "时间未知" : readTimeFormatter.format(new Date(value));
}
