import { useLibrary } from "../../library/LibraryContext";
import { Download, FileText } from "lucide-react";
import type { RefCallback } from "react";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import { writeTransferSource } from "../../../platform/transfer-station-drag";

export function BrokerReportRow({
  onOpen,
  report,
  rowRef,
}: {
  onOpen(): void;
  report: BrokerReportResource;
  rowRef?: RefCallback<HTMLLIElement>;
}) {
  const library = useLibrary();
  return (
    <li
      className="broker-report-row"
      draggable
      onContextMenu={(event) => library?.openSourceMenu(event, { kind: "brokerReport", reportId: report.id }, onOpen)}
      onDragStart={(event) => writeTransferSource(
        event.dataTransfer,
        {
          kind: "brokerReport",
          reportId: report.id,
        },
        { title: report.title, sourceLabel: "研报" },
      )}
      ref={rowRef}
    >
      <button aria-label={`打开研报：${report.title}`} onClick={onOpen} type="button">
        <span className="broker-report-file-icon"><FileText aria-hidden="true" size={18} /></span>
        <span className="broker-report-primary">
          <strong>{report.title}</strong>
          <span className="broker-report-metadata">
            {compact([report.institution, report.author, report.industryName]).join(" · ")}
          </span>
        </span>
        <span className="broker-report-secondary">
          {report.reportDate ? (
            <time dateTime={report.reportDate}>{formatReportDate(report.reportDate)}</time>
          ) : null}
          <small>{formatBytes(report.sizeBytes)}</small>
          <small>{report.readAtMs === null ? "未读" : "已读"}</small>
        </span>
        {report.downloadState === "current" ? (
          <span className="broker-report-downloaded">
            <Download aria-hidden="true" size={14} /> 已下载
          </span>
        ) : report.downloadState === "outdated" ? (
          <span className="broker-report-downloaded">
            <Download aria-hidden="true" size={14} /> 有旧版
          </span>
        ) : null}
      </button>
    </li>
  );
}

export function formatReportDate(value: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/u.exec(value);
  if (!match) return value;
  return `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日`;
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function compact(values: Array<string | null>): string[] {
  return values.flatMap((value) => value?.trim() ? [value.trim()] : []);
}
