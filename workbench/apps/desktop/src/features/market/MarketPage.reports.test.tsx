import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketPage, type MarketActions } from "./MarketPage";
import {
  sampleReport,
  sampleReportsBinding,
} from "./market-report.test-fixtures";
import type {
  BrokerReportPageResource,
  BrokerReportResource,
} from "../../local-backend/research-repository/broker-reports/contracts";

vi.mock(
  "../research-repository/broker-reports/reader/BrokerReportReader",
  () => ({
    BrokerReportReader: ({
      report,
      onBack,
      backLabel,
    }: {
      report: BrokerReportResource;
      onBack(): void;
      backLabel: string;
    }) => (
      <div>
        <h2>{report.title}</h2>
        <button onClick={onBack}>{backLabel}</button>
      </div>
    ),
  }),
);
const symbols = [
  { code: "00700.HK", name: "腾讯控股" },
  { code: "600519.SH", name: "贵州茅台" },
];
const actions: MarketActions = {
  marketWatchlist: async () => ({ revision: 1, symbols }),
  marketSeries: async (code, interval) => ({
    code,
    interval,
    currency: "HKD",
    source: "fixture",
    fetchedAt: 1,
    bars: [],
  }),
};
afterEach(cleanup);

describe("market related reports", () => {
  it("does not look up hidden pages and cancels lookups when the page becomes inactive", async () => {
    const binding = sampleReportsBinding();
    let resolve!: (page: BrokerReportPageResource) => void;
    const pending = new Promise<BrokerReportPageResource>(done => { resolve = done; });
    const signals: AbortSignal[] = [];
    binding.actions.findReports = vi.fn<NonNullable<typeof binding.actions.findReports>>((_query, signal) => {
      signals.push(signal!);
      return pending;
    });
    const props = { actions, readOnly: false, brokerReports: binding, onResearch: async () => {} };
    const view = render(<MarketPage {...props} active={false} />);
    expect(binding.actions.findReports).not.toHaveBeenCalled();
    view.rerender(<MarketPage {...props} active />);
    await waitFor(() => expect(binding.actions.findReports).toHaveBeenCalledTimes(2));
    view.rerender(<MarketPage {...props} active={false} />);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    await act(async () => resolve({ data: [sampleReport()], nextCursor: null, source: "cloud" }));
    expect(screen.queryByRole("button", { name: "相关研报 1" })).toBeNull();
  });

  it("loads metadata without downloads or AI, reuses it across periods, and opens the existing reader with a return path", async () => {
    const binding = sampleReportsBinding();
    binding.actions.findReports = vi.fn(binding.actions.findReports!);
    binding.actions.download = vi.fn(binding.actions.download);
    binding.actions.contentSource = vi.fn(binding.actions.contentSource);
    const research = vi.fn(async () => {});
    render(
      <MarketPage
        actions={actions}
        active
        readOnly={false}
        brokerReports={binding}
        onResearch={research}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "相关研报 1" }));
    expect(binding.actions.findReports).toHaveBeenCalledTimes(2);
    expect(research).not.toHaveBeenCalled();
    expect(binding.actions.download).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "周 K" }));
    fireEvent.click(screen.getByRole("button", { name: "结合行情继续研究" }));
    await waitFor(() =>
      expect(research).toHaveBeenCalledWith(
        expect.stringContaining(sampleReport().title),
      ),
    );
    expect(research).toHaveBeenCalledWith(
      expect.stringContaining("尚未读取 PDF 正文"),
    );
    fireEvent.click(
      screen.getByRole("button", { name: `打开研报：${sampleReport().title}` }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "返回看盘" }));
    expect(screen.getByRole("heading", { name: "腾讯控股" })).toBeVisible();
    expect(screen.getByRole("button", { name: "周 K" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(binding.actions.contentSource).toHaveBeenCalledWith(
      sampleReport().id,
      expect.stringContaining("market-report-open"),
    );
    expect(binding.actions.findReports).toHaveBeenCalledTimes(2);
  });

  it("aborts old lookups and never shows or sends a previous stock's late reports", async () => {
    let resolve!: (page: BrokerReportPageResource) => void;
    const pending = new Promise<BrokerReportPageResource>((done) => {
      resolve = done;
    });
    const binding = sampleReportsBinding();
    const signals: AbortSignal[] = [];
    binding.actions.findReports = vi.fn<NonNullable<typeof binding.actions.findReports>>((query, signal) => {
      signals.push(signal!);
      return query === "00700" || query === "腾讯"
        ? pending
        : Promise.resolve({ data: [], nextCursor: null, source: "cloud" });
    });
    const research = vi.fn(async () => {});
    render(
      <MarketPage
        actions={actions}
        active
        readOnly={false}
        brokerReports={binding}
        onResearch={research}
      />,
    );
    await waitFor(() =>
      expect(binding.actions.findReports).toHaveBeenCalledTimes(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "贵州茅台 600519.SH" }));
    fireEvent.click(screen.getByRole("button", { name: "相关研报" }));
    await screen.findByText("暂未找到这家公司的相关研报。");
    expect(signals[0].aborted).toBe(true);
    await act(async () =>
      resolve({ data: [sampleReport()], nextCursor: null, source: "cloud" }),
    );
    expect(screen.queryByText(sampleReport().title)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "结合行情继续研究" }));
    expect(research).toHaveBeenCalledWith(
      expect.not.stringContaining(sampleReport().title),
    );
  });

  it("shows lookup failures, retries, and labels a local-history fallback", async () => {
    const binding = sampleReportsBinding();
    binding.actions.findReports = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        data: [sampleReport()],
        nextCursor: null,
        source: "localHistory",
      });
    render(
      <MarketPage
        actions={actions}
        active
        readOnly={false}
        brokerReports={binding}
        onResearch={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "相关研报" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "重新加载研报" }),
    );
    await screen.findByRole("button", {
      name: `打开研报：${sampleReport().title}`,
    });
    expect(
      screen.getByText("当前包含本地缓存结果，可能不是最新研报。"),
    ).toBeVisible();
  });
});
