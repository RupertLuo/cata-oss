// Boundary: Renderer tests for the inline broker-report PDF reader.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrokerReportResource } from "../../../../local-backend/research-repository/broker-reports/contracts";
import type { AppFailure } from "../../../../local-backend/app-failure";
import { BrokerReportReader } from "./BrokerReportReader";
import type { BrokerPdfDocument, BrokerPdfLoadingTask } from "./pdfjs";

vi.mock("./PdfDocumentView", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    PdfDocumentView: forwardRef(function MockPdfDocumentView({
      document,
      initialPosition,
      onInitialPageFailed,
      onInitialPageRendered,
      onPositionChange,
    }: {
      document: { numPages: number };
      initialPosition?: { pageNumber: number; pageOffset: number };
      onInitialPageFailed?(): void;
      onInitialPageRendered?(): void;
      onPositionChange(position: { pageNumber: number; pageOffset: number }): void;
    }, ref) {
      useImperativeHandle(ref, () => ({
        restorePosition() {},
        scrollToPage(pageNumber: number) {
          onPositionChange({ pageNumber, pageOffset: 0 });
        },
      }));
      return (
        <div data-initial-position={JSON.stringify(initialPosition)} data-testid="pdf-document-view">
          连续阅读 {document.numPages} 页
          <button onClick={onInitialPageRendered} type="button">初始页渲染成功</button>
          <button onClick={onInitialPageFailed} type="button">初始页渲染失败</button>
        </div>
      );
    }),
  };
});

afterEach(cleanup);

describe("BrokerReportReader", () => {
  it("allows reading in frozen mode without download or read-state mutations", async () => {
    const download = vi.fn();
    const markRead = vi.fn();
    render(<BrokerReportReader readOnly backLabel="返回看盘" report={report}
      source={{ url: "https://fixture.invalid/report.pdf", httpHeaders: {} }}
      loadPdf={() => ({ promise: Promise.resolve({ numPages: 1, getPage: vi.fn(), destroy: vi.fn() }), destroy: vi.fn() })}
      onBack={() => {}} onDownload={download} onMarkRead={markRead} />);
    fireEvent.click(await screen.findByRole("button", { name: "初始页渲染成功" }));
    expect(screen.getByRole("button", { name: "下载到本机" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "返回看盘" })).toBeVisible();
    expect(markRead).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it("loads the authenticated source, returns to the list, navigates pages, and requests a download", async () => {
    const source = {
      url: "http://127.0.0.1:43123/v1/reports/r-1/content",
      httpHeaders: { Authorization: "Bearer private-capability" },
    };
    const loadingTask = {
      promise: Promise.resolve({ numPages: 2, getPage: vi.fn(), destroy: vi.fn() }),
      destroy: vi.fn(),
    };
    const loadPdf = vi.fn(() => loadingTask);
    const downloadResult = deferred<BrokerReportResource>();
    const download = vi.fn(() => downloadResult.promise);
    const markRead = vi.fn().mockResolvedValue({
      ...report,
      readAtMs: 100,
      lastReadAtMs: 100,
    });
    const onBack = vi.fn();
    const { rerender } = render(
      <BrokerReportReader
        loadPdf={loadPdf}
        onBack={onBack}
        onDownload={download}
        onMarkRead={markRead}
        report={report}
        source={source}
      />,
    );

    await screen.findByText("连续阅读 2 页");
    fireEvent.click(screen.getByRole("button", { name: "返回研报列表" }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(loadPdf).toHaveBeenCalledWith(
      source,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(screen.queryByRole("button", { name: "上一页" })).not.toBeInTheDocument();
    expect(markRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "初始页渲染成功" }));
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("连续阅读 2 页")).toBeVisible();
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "初始页渲染成功" }));
    expect(markRead).toHaveBeenCalledOnce();
    expect(markRead).toHaveBeenCalledWith(report.id);

    fireEvent.click(screen.getByRole("button", { name: "下载到本机" }));
    expect(download).toHaveBeenCalledOnce();
    downloadResult.resolve({ ...report, downloadState: "current" });
    rerender(
      <BrokerReportReader
        loadPdf={loadPdf}
        onBack={onBack}
        onDownload={download}
        onMarkRead={markRead}
        report={{ ...report, downloadState: "current" }}
        source={source}
      />,
    );
    expect(screen.getByText("已下载，可离线阅读")).toBeVisible();
    expect(screen.getByRole("button", { name: "返回研报列表" })).toBeVisible();
  });

  it("shows truthful connecting, byte-loading, parsing, and initial-page stages", async () => {
    const loadingTask = deferred<BrokerPdfLoadingTask>();
    const document = deferred<BrokerPdfDocument>();
    const loadPdf = vi.fn(() => loadingTask.promise);
    const source = {
      id: "content#broker-report-open-1",
      url: "",
      httpHeaders: { Authorization: "" },
      loadRange: vi.fn(),
    };
    const progressReport = { ...report, sizeBytes: 2 * 1024 * 1024 };
    const view = render(
      <BrokerReportReader
        loadPdf={loadPdf}
        onBack={vi.fn()}
        onDownload={vi.fn()}
        onMarkRead={vi.fn()}
        openProgress={null}
        report={progressReport}
        source={source}
      />,
    );

    expect(screen.getByText("文件大小 2.0 MB · 正在连接")).toBeVisible();
    view.rerender(
      <BrokerReportReader
        loadPdf={loadPdf}
        onBack={vi.fn()}
        onDownload={vi.fn()}
        onMarkRead={vi.fn()}
        openProgress={{ loaded: 1024 * 1024, total: 2 * 1024 * 1024 }}
        report={progressReport}
        source={source}
      />,
    );
    expect(screen.getByText("已加载 1.0 MB / 2.0 MB（50%）")).toBeVisible();

    loadingTask.resolve({ promise: document.promise, destroy: vi.fn() });
    expect(await screen.findByText("文件已加载，正在解析 PDF")).toBeVisible();
    document.resolve({ numPages: 1, getPage: vi.fn() } as unknown as BrokerPdfDocument);
    await screen.findByText("连续阅读 1 页");
    expect(screen.getByText("文件已加载，正在解析 PDF")).toBeVisible();
    expect(screen.queryByRole("button", { name: "上一页" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "初始页渲染成功" }));
    expect(screen.queryByText("文件已加载，正在解析 PDF")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "上一页" })).toBeVisible();
  });

  it("surfaces an initial-page render failure without marking the report read", async () => {
    const markRead = vi.fn();
    render(
      <BrokerReportReader
        loadPdf={() => ({
          promise: Promise.resolve({ numPages: 1, getPage: vi.fn(), destroy: vi.fn() }),
          destroy: vi.fn(),
        })}
        onBack={vi.fn()}
        onDownload={vi.fn()}
        onMarkRead={markRead}
        report={report}
        source={{ url: "http://127.0.0.1/content", httpHeaders: { Authorization: "Bearer x" } }}
      />,
    );

    await screen.findByText("连续阅读 1 页");
    fireEvent.click(screen.getByRole("button", { name: "初始页渲染失败" }));

    expect(screen.getByRole("alert")).toHaveTextContent("PDF 无法打开");
    expect(markRead).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "上一页" })).not.toBeInTheDocument();
  });

  it("shows the load failure while retaining the local Back button", async () => {
    render(
      <BrokerReportReader
        loadPdf={() => ({ promise: Promise.reject(new Error("invalid PDF")), destroy: vi.fn() })}
        onBack={vi.fn()}
        onDownload={vi.fn()}
        onMarkRead={vi.fn()}
        report={report}
        source={{ url: "http://127.0.0.1/content", httpHeaders: { Authorization: "Bearer x" } }}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("PDF 无法打开");
    expect(screen.getByRole("button", { name: "返回研报列表" })).toBeVisible();
  });

  it("updates the last-read time once for an already-read report and explains an outdated download", async () => {
    const markRead = vi.fn();
    render(
      <BrokerReportReader
        loadPdf={() => ({
          promise: Promise.resolve({ numPages: 1, getPage: vi.fn(), destroy: vi.fn() }),
          destroy: vi.fn(),
        })}
        onBack={vi.fn()}
        onDownload={vi.fn()}
        onMarkRead={markRead}
        report={{
          ...report,
          readAtMs: 100,
          lastReadAtMs: 100,
          downloadState: "outdated",
        }}
        source={{ url: "http://127.0.0.1/content", httpHeaders: { Authorization: "Bearer x" } }}
      />,
    );

    await screen.findByText("连续阅读 1 页");
    fireEvent.click(screen.getByRole("button", { name: "初始页渲染成功" }));

    expect(markRead).toHaveBeenCalledOnce();
    expect(markRead).toHaveBeenCalledWith(report.id);
    expect(screen.getByText(/本机保存的是旧版/)).toBeVisible();
    expect(screen.getByRole("button", { name: "更新本机下载" })).toBeVisible();
  });

  it("shows shared running and failed download state after remount", () => {
    const onDownload = vi.fn().mockResolvedValue(report);
    const props = {
      loadPdf: () => ({
        promise: Promise.resolve({ numPages: 1, getPage: vi.fn(), destroy: vi.fn() }),
        destroy: vi.fn(),
      }),
      onBack: vi.fn(),
      onDownload,
      onMarkRead: vi.fn(),
      report,
      source: {
        url: "http://127.0.0.1/content",
        httpHeaders: { Authorization: "Bearer x" },
      },
    };
    const first = render(
      <BrokerReportReader
        {...props}
        downloadActivity={{
          status: "running",
          receivedBytes: 512,
          totalBytes: report.sizeBytes,
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "正在下载" })).toBeDisabled();
    expect(screen.getByText("下载中 50%")).toBeVisible();

    first.unmount();
    render(
      <BrokerReportReader
        {...props}
        downloadActivity={{ status: "failed", failure: failure("broker_report_download_failed") }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("券商研报下载失败。");
    expect(screen.getByRole("alert")).toHaveTextContent("请稍后重试下载。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("broker_report_download_failed message");
    expect(screen.getByText("raw_broker_report_download_failed")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "下载到本机" }));
    expect(onDownload).toHaveBeenCalledWith(report.id);
  });
});

function failure(code: string): AppFailure {
  return {
    action: "Retry the download.",
    code,
    diagnostic: {
      rawAction: null,
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      source: "local-core",
    },
    message: `${code} message`,
    retryable: true,
    status: 503,
  };
}

const report: BrokerReportResource = {
  id: `rh_${"a".repeat(64)}`,
  title: "半导体行业深度",
  institution: "示例证券",
  author: "研究员",
  reportDate: "20260719",
  tsCode: "000001.SZ",
  securityName: "示例公司",
  industryName: "半导体",
  reportType: "行业研究",
  sizeBytes: 1024,
  contentVersion: `cv_${"b".repeat(64)}`,
  readAtMs: null,
  lastReadAtMs: null,
  downloadState: "notDownloaded",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => { resolve = fulfill; });
  return { promise, resolve };
}
