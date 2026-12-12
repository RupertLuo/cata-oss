// Boundary: Workbench Renderer broker-report reader; owns inline PDF presentation only.

import { ArrowLeft, ChevronLeft, ChevronRight, Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type {
  BrokerReportPdfSource,
  BrokerReportResource,
} from "../../../../local-backend/research-repository/broker-reports/contracts";
import { toAppFailure, type AppFailure } from "../../../../local-backend/app-failure";
import type {
  BrokerReportDownloadActivity,
} from "../../../../state/research-repository/broker-reports/state";
import { formatBytes } from "../BrokerReportRow";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";
import {
  PdfDocumentView,
  type PdfDocumentViewHandle,
  type PdfReaderPosition,
} from "./PdfDocumentView";
import {
  loadBrokerReportPdf,
  type BrokerPdfDocument,
  type BrokerPdfLoadProgress,
  type BrokerPdfLoadingTask,
} from "./pdfjs";
import { recordBestEffortFailureHandler, recordFailure, recordFailureHandler } from "../../../../platform/error-diagnostics";

function formatPercent(progress?: BrokerPdfLoadProgress | null): string {
  if (!progress || progress.total <= 0) return "";
  return ` ${Math.min(100, Math.floor(progress.loaded * 100 / progress.total))}%`;
}

function formatProgress(progress: BrokerPdfLoadProgress): string {
  const loaded = Math.min(progress.loaded, progress.total);
  return `已加载 ${formatBytes(loaded)} / ${formatBytes(progress.total)}（${Math.floor(loaded * 100 / progress.total)}%）`;
}

export function BrokerReportReader({
  backLabel = "返回研报列表",
  readOnly = false,
  loadPdf = loadBrokerReportPdf,
  initialPosition,
  onBack,
  onDownload,
  onMarkRead,
  onPositionChange,
  downloadActivity,
  openProgress,
  report,
  source,
  readFailure = null,
}: {
  backLabel?: string;
  readOnly?: boolean;
  loadPdf?: (
    source: BrokerReportPdfSource,
    onProgress?: (progress: BrokerPdfLoadProgress) => void,
    signal?: AbortSignal,
  ) => BrokerPdfLoadingTask | Promise<BrokerPdfLoadingTask>;
  initialPosition?: PdfReaderPosition;
  onBack(): void;
  onDownload(reportId: string): Promise<BrokerReportResource>;
  onMarkRead(reportId: string): Promise<BrokerReportResource>;
  onPositionChange?(position: PdfReaderPosition): void;
  downloadActivity?: BrokerReportDownloadActivity | null;
  openProgress?: BrokerPdfLoadProgress | null;
  report: BrokerReportResource;
  source: BrokerReportPdfSource;
  readFailure?: AppFailure | null;
}) {
  const [document, setDocument] = useState<BrokerPdfDocument | null>(null);
  const [pageNumber, setPageNumber] = useState(initialPosition?.pageNumber ?? 1);
  const [loadFailure, setLoadFailure] = useState<AppFailure | null>(null);
  const [loadProgress, setLoadProgress] = useState<BrokerPdfLoadProgress | null>(null);
  const [parsing, setParsing] = useState(false);
  const [initialPageRendered, setInitialPageRendered] = useState(false);
  const readAttemptedFor = useRef<string | null>(null);
  const documentViewRef = useRef<PdfDocumentViewHandle>(null);

  useEffect(() => {
    readAttemptedFor.current = null;
  }, [report.id]);

  const markReadAfterInitialPage = useCallback(() => {
    setInitialPageRendered(true);
    if (readOnly || readAttemptedFor.current === report.id) return;
    readAttemptedFor.current = report.id;
    // error-policy: best-effort read receipt cannot change the visible broker report
    void (async () => onMarkRead(report.id))()
      .catch(recordBestEffortFailureHandler("broker-report.mark-read"));
  }, [onMarkRead, report.id, readOnly]);

  useEffect(() => {
    let active = true;
    let task: BrokerPdfLoadingTask | null = null;
    const abort = new AbortController();
    setDocument(null);
    setPageNumber(initialPosition?.pageNumber ?? 1);
    setLoadFailure(null);
    setLoadProgress(null);
    setParsing(false);
    setInitialPageRendered(false);
    const onProgress = (progress: BrokerPdfLoadProgress) => {
      if (active) setLoadProgress(progress);
    };
    const loading = (async () => loadPdf(source, onProgress, abort.signal))().then((value) => {
      task = value;
      if (!active) {
        observeTaskDestroy(value);
        return undefined;
      }
      if (source.loadRange) setParsing(true);
      return value.promise;
    }).then((value) => {
      if (active && value) {
        setDocument(value);
        setParsing(true);
      }
    });
    void Promise.allSettled([loading]).then(([outcome]) => {
      if (outcome.status === "rejected") {
        recordFailure("broker-report.pdf.open", outcome.reason);
        if (active) setLoadFailure(toAppFailure(outcome.reason, PDF_OPEN_FAILURE));
      }
    });
    return () => {
      active = false;
      abort.abort();
      if (task) observeTaskDestroy(task);
    };
  }, [loadPdf, source.id ?? source.url, source.httpHeaders.Authorization]);

  const failInitialPage = useCallback(() => {
    setInitialPageRendered(false);
    setLoadFailure(PDF_RENDER_FAILURE);
  }, []);
  const effectiveProgress = openProgress ?? loadProgress;
  const hasProgress = Boolean(effectiveProgress && effectiveProgress.total > 0);
  const progressComplete = Boolean(
    effectiveProgress
      && effectiveProgress.total > 0
      && effectiveProgress.loaded >= effectiveProgress.total,
  );
  const loadingDetail = parsing || progressComplete || document
    ? "文件已加载，正在解析 PDF"
    : hasProgress && effectiveProgress
      ? formatProgress(effectiveProgress)
      : `文件大小 ${formatBytes(report.sizeBytes)} · 正在连接`;
  const downloaded = report.downloadState === "current";
  const downloading = downloadActivity?.status === "running";
  const downloadProgress = downloading
    ? {
      loaded: downloadActivity.receivedBytes,
      total: downloadActivity.totalBytes,
    }
    : null;

  const download = () => {
    if (readOnly || downloading || downloaded) return;
    void onDownload(report.id).catch(recordFailureHandler("broker-report.download"));
  };

  return (
    <div className="broker-report-reader">
      <header className="broker-report-reader-toolbar">
        <button aria-label={backLabel} onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={16} />
        </button>
        <div className="broker-report-reader-title">
          <strong>{report.title}</strong>
          <small>{report.institution ?? ""}</small>
        </div>
        {downloaded ? (
          <span className="broker-report-reader-downloaded">已下载，可离线阅读</span>
        ) : (
          <button
            aria-label={downloading
              ? "正在下载"
              : report.downloadState === "outdated" ? "更新本机下载" : "下载到本机"}
            disabled={readOnly || downloading}
            onClick={() => void download()}
            type="button"
          >
            <Download aria-hidden="true" size={16} />
            {downloading
              ? `下载中${formatPercent(downloadProgress)}`
              : report.downloadState === "outdated" ? "更新下载" : "下载"}
          </button>
        )}
      </header>
      {report.downloadState === "outdated" && !downloaded ? (
        <p className="broker-reports-status is-offline">本机保存的是旧版，当前优先在线阅读</p>
      ) : null}
      <div className="broker-report-reader-stage">
        {document && !loadFailure ? (
          <PdfDocumentView
            document={document}
            initialPosition={initialPosition}
            onInitialPageFailed={failInitialPage}
            onInitialPageRendered={markReadAfterInitialPage}
            onPositionChange={(position) => {
              setPageNumber(position.pageNumber);
              onPositionChange?.(position);
            }}
            ref={documentViewRef}
          />
        ) : null}
        {!loadFailure && !initialPageRendered ? (
          <div className="broker-report-reader-content broker-report-reader-loading">
            <div className="broker-report-loading-card">
              <p role="status">正在打开 PDF…</p>
              <progress
                aria-label="PDF 加载进度"
                className="broker-report-reader-progress"
                max={hasProgress && effectiveProgress
                  ? effectiveProgress.total
                  : report.sizeBytes}
                value={hasProgress && effectiveProgress
                  ? Math.min(effectiveProgress.loaded, effectiveProgress.total)
                  : 0}
              />
              <small>{loadingDetail}</small>
            </div>
          </div>
        ) : null}
        {loadFailure ? (
          <div className="broker-report-reader-content">
            <ErrorNotice compact context="PDF 无法打开" failure={loadFailure} />
          </div>
        ) : null}
      </div>
      {downloadActivity?.failure ? (
        <ErrorNotice compact context="券商研报下载失败" failure={downloadActivity.failure} />
      ) : null}
      {readFailure ? (
        <ErrorNotice compact context="券商研报阅读状态保存失败" failure={readFailure} />
      ) : null}
      {document && initialPageRendered && !loadFailure ? (
        <footer className="broker-report-reader-pagination">
          <button
            aria-label="上一页"
            disabled={pageNumber <= 1}
            onClick={() => documentViewRef.current?.scrollToPage(Math.max(1, pageNumber - 1))}
            type="button"
          >
            <ChevronLeft aria-hidden="true" size={16} />
          </button>
          <span>{pageNumber} / {document.numPages}</span>
          <button
            aria-label="下一页"
            disabled={pageNumber >= document.numPages}
            onClick={() => documentViewRef.current?.scrollToPage(Math.min(document.numPages, pageNumber + 1))}
            type="button"
          >
            <ChevronRight aria-hidden="true" size={16} />
          </button>
        </footer>
      ) : null}
    </div>
  );
}

function observeTaskDestroy(task: BrokerPdfLoadingTask): void {
  const destroying = (async () => task.destroy())();
  void Promise.allSettled([destroying]).then(([outcome]) => {
    if (outcome.status === "rejected") {
      // error-policy: best-effort PDF task cleanup cannot replace the closed report reader result
      recordBestEffortFailureHandler("broker-report.pdf.destroy")(outcome.reason);
    }
  });
}

const PDF_OPEN_FAILURE: AppFailure = {
  action: "请检查网络或稍后重试。",
  code: "broker_report_pdf_open_failed",
  diagnostic: null,
  message: "PDF 无法打开。",
  retryable: true,
  status: null,
};

const PDF_RENDER_FAILURE: AppFailure = {
  action: "请重新打开研报。",
  code: "broker_report_pdf_render_failed",
  diagnostic: null,
  message: "PDF 首页渲染失败。",
  retryable: true,
  status: null,
};
