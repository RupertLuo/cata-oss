import { useMemo, useState } from "react";
import { createRequestId } from "../../local-backend/request-id";
import type { BrokerReportResource } from "../../local-backend/research-repository/broker-reports/contracts";
import type { BrokerReportsBinding } from "../research-repository/broker-reports/binding";
import { BrokerReportReader } from "../research-repository/broker-reports/reader/BrokerReportReader";
import "../research-repository/research-repository.css";
import "../research-repository/broker-reports/broker-reports.css";

export function MarketReportReader({
  report,
  binding,
  onBack,
  readOnly,
}: {
  report: BrokerReportResource;
  binding: BrokerReportsBinding;
  onBack(): void;
  readOnly: boolean;
}) {
  const [current, setCurrent] = useState(report);
  const [downloading, setDownloading] = useState(false);
  const [loadId] = useState(() => createRequestId("market-report-open"));
  const source = useMemo(
    () => binding.actions.contentSource(report.id, loadId),
    [binding.actions, report.id, loadId],
  );
  return (
    <section className="research-repository-page" aria-label="看盘研报阅读器">
      <BrokerReportReader
        backLabel="返回看盘"
        readOnly={readOnly}
        report={current}
        source={source}
        onBack={onBack}
        onMarkRead={binding.actions.markRead}
        onDownload={async (id) => {
          setDownloading(true);
          try {
            const downloaded = await binding.actions.download(id);
            setCurrent(downloaded);
            return downloaded;
          } finally {
            setDownloading(false);
          }
        }}
        downloadActivity={
          downloading && binding.state.downloadByReport[report.id]?.status !== "running"
            ? {
                status: "running",
                receivedBytes: 0,
                totalBytes: report.sizeBytes,
              }
            : binding.state.downloadByReport[report.id]
        }
        readFailure={binding.state.readFailures[report.id]}
      />
    </section>
  );
}
