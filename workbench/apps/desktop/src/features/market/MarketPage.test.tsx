// Renderer-owned synthetic quotes; these tests never call Tushare or an AI provider.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketPage } from "./MarketPage";
import type { HomeChannelActions } from "../../state/selected-channel/home/binding";
import type {
  MarketSeries,
  MarketWatchlist,
} from "../../local-backend/selected-channel/home/market";
const symbols = [
  { code: "00700.HK", name: "腾讯控股" },
  { code: "600519.SH", name: "贵州茅台" },
];
function series(
  code: string,
  interval: "day" | "minute" = "day",
): MarketSeries {
  return {
    code,
    interval,
    currency: code.endsWith("HK") ? "HKD" : "CNY",
    fetchedAt: 1,
    source: "Test fixture",
    bars: [
      {
        time: interval === "day" ? "20260911" : "2026-09-11 10:00:00",
        open: 101,
        high: 106,
        low: 99,
        close: 105,
        volume: 1000,
        amount: 100000,
      },
    ],
  };
}
function actions(
  overrides: Partial<HomeChannelActions> = {},
): HomeChannelActions {
  return {
    load: vi.fn(),
    start: vi.fn(),
    select: vi.fn(),
    startTurn: vi.fn(),
    startSideConversation: vi.fn(),
    startSideTurn: vi.fn(),
    guideTurn: vi.fn(),
    rerun: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    newDraft: vi.fn(),
    marketWatchlist: vi.fn(async () => ({ revision: 1, symbols })),
    marketSeries: vi.fn(async (code, interval) => series(code, interval)),
    ...overrides,
  };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("market workspace", () => {
  it("loads quotes for every watchlist stock without selecting each one", async () => {
    const api = actions({ marketSeries: vi.fn(async (code, interval) => {
      const value = series(code, interval);
      return { ...value, bars: [{ ...value.bars[0], time: "20260910", close: 100 }, ...value.bars] };
    }) });
    render(<MarketPage actions={api} active readOnly={false} onResearch={async () => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).toHaveTextContent("105.00"));
    expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).toHaveTextContent("+5.00%");
    expect(screen.getByRole("heading", { name: "腾讯控股" })).toBeVisible();
    expect(api.marketSeries).toHaveBeenCalledTimes(2);
  });

  it("cancels queued watchlist reads while inactive and resumes missing quotes on return", async () => {
    const extra = { code: "300750.SZ", name: "宁德时代" };
    let pending: AbortSignal | undefined;
    const api = actions({
      marketWatchlist: vi.fn(async () => ({ revision: 1, symbols: [...symbols, extra] })),
      marketSeries: vi.fn((code, interval, signal) => code === "600519.SH"
        ? new Promise<MarketSeries>((_resolve, reject) => {
          pending = signal;
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }) : Promise.resolve(series(code, interval))),
    });
    const view = render(<MarketPage actions={api} active readOnly={false} onResearch={async () => {}} />);
    await screen.findByRole("img");
    expect(api.marketSeries).toHaveBeenCalledTimes(2);
    view.rerender(<MarketPage actions={api} active={false} readOnly={false} onResearch={async () => {}} />);
    await act(async () => {});
    expect(pending?.aborted).toBe(true);
    expect(api.marketSeries).toHaveBeenCalledTimes(2);
    vi.mocked(api.marketSeries!).mockImplementation(async (code, interval) => series(code, interval));
    view.rerender(<MarketPage actions={api} active readOnly={false} onResearch={async () => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "宁德时代 300750.SZ" })).toHaveTextContent("105.00"));
    expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).toHaveTextContent("105.00");
  });

  it("adds a searched stock without manual code/name entry and reveals it across filters", async () => {
    const found = { code: "300750.SZ", name: "宁德时代" };
    const api = actions({
      marketSearch: vi.fn(async () => [found]),
      marketWatchlist: vi.fn(async (update) =>
        update
          ? { ...update, revision: update.revision + 1 }
          : { revision: 1, symbols },
      ),
    });
    render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    await screen.findByRole("img", { name: /K线图/ });
    fireEvent.click(screen.getByRole("button", { name: "港股" }));
    fireEvent.click(screen.getByRole("button", { name: "添加自选" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索股票" }), {
      target: { value: "宁德" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "添加宁德时代 300750.SZ" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "宁德时代" })).toBeVisible(),
    );
    expect(screen.getByRole("button", { name: "全部" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByRole("button", { name: "宁德时代 300750.SZ" }),
    ).toBeVisible();
    expect(api.marketWatchlist).toHaveBeenCalledWith({
      revision: 1,
      symbols: [...symbols, found],
    });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("reuses daily data when switching week/month and only starts research on click", async () => {
    const api = actions(),
      research = vi.fn(async (_prompt: string) => {});
    render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={research}
      />,
    );
    await screen.findByRole("img", { name: /K线图/ });
    fireEvent.click(screen.getByRole("button", { name: "周 K" }));
    fireEvent.click(screen.getByRole("button", { name: "月 K" }));
    fireEvent.click(screen.getByRole("button", { name: "MACD" }));
    fireEvent.click(screen.getByRole("button", { name: "BOLL 布林带" }));
    expect(screen.getByRole("button", { name: "MACD" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(api.marketSeries).toHaveBeenCalledTimes(2);
    expect(research).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "结合行情继续研究" }));
    await waitFor(() => expect(research).toHaveBeenCalledTimes(1));
    expect(research.mock.calls[0]?.[0]).toContain("腾讯控股");
  });
  it("ignores a late quote for the previously selected stock", async () => {
    let release!: (v: MarketSeries) => void;
    const api = actions({
      marketSeries: vi.fn((code) =>
        code === "00700.HK"
          ? new Promise<MarketSeries>((r) => {
              release = r;
            })
          : Promise.resolve(series(code)),
      ),
    });
    render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /贵州茅台 600519.SH/ }),
    );
    await screen.findByRole("img", { name: /价格单位CNY/ });
    await act(async () => release(series("00700.HK")));
    expect(screen.queryByRole("img", { name: /价格单位HKD/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "贵州茅台" })).toBeTruthy();
  });
  it("persists a collection edit with its revision and disables writes in read-only mode", async () => {
    const save = vi.fn(async (update?: MarketWatchlist) =>
      update ? { ...update, revision: 2 } : { revision: 1, symbols },
    );
    const api = actions({ marketWatchlist: save });
    const view = render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "移除腾讯控股" }),
    );
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({ revision: 1, symbols: [symbols[1]] }),
    );
    view.rerender(
      <MarketPage actions={api} active readOnly onResearch={async () => {}} />,
    );
    expect(screen.getByRole("button", { name: "添加自选" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "移除贵州茅台" })).toBeDisabled();
  });
  it("shows unavailable data honestly and does not call the provider while inactive", async () => {
    const api = actions({
      marketSeries: vi.fn(async () => {
        throw { code: "market_credentials_unavailable" };
      }),
    });
    const view = render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    await screen.findByText(/行情服务尚未配置/);
    expect(screen.queryByRole("img")).toBeNull();
    view.rerender(
      <MarketPage
        actions={api}
        active={false}
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    expect(api.marketSeries).toHaveBeenCalledTimes(2);
  });
  it("stops minute polling when the workspace becomes inactive", async () => {
    const api = actions();
    const view = render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    await screen.findByRole("img");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-11T02:00:00Z"));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "分时" })),
    );
    const count = vi.mocked(api.marketSeries!).mock.calls.length;
    view.rerender(
      <MarketPage
        actions={api}
        active={false}
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(180000));
    expect(api.marketSeries).toHaveBeenCalledTimes(count);
  });
  it.each(["market_auth_unavailable", "market_permission_denied"])(
    "stops polling after %s, including visibility changes",
    async (code) => {
      const api = actions();
      render(
        <MarketPage
          actions={api}
          active
          readOnly={false}
          onResearch={async () => {}}
        />,
      );
      await screen.findByRole("img");
      vi.mocked(api.marketSeries!).mockRejectedValue({ code });
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-11T02:00:00Z"));
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "分时" })),
      );
      expect(
        screen.getByText(
          code === "market_auth_unavailable"
            ? /行情账号授权暂不可用/
            : /未开通此数据集权限/,
        ),
      ).toBeVisible();
      const count = vi.mocked(api.marketSeries!).mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(180000));
      await act(async () =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      expect(api.marketSeries).toHaveBeenCalledTimes(count);
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "刷新行情" })),
      );
      expect(api.marketSeries).toHaveBeenCalledTimes(count + 2);
    },
  );
  it("aborts hidden requests and resumes once when visible", async () => {
    const pendingSignals: AbortSignal[] = [];
    const api = actions({
      marketSeries: vi.fn((code, interval, signal) => {
        if (signal) pendingSignals.push(signal);
        return new Promise<MarketSeries>((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      }),
    });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      render(
        <MarketPage
          actions={api}
          active
          readOnly={false}
          onResearch={async () => {}}
        />,
      );
      await waitFor(() => expect(api.marketSeries).toHaveBeenCalledTimes(2));
      hidden.mockReturnValue(true);
      await act(async () =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      expect(pendingSignals).toHaveLength(2);
      expect(pendingSignals.every(signal => signal.aborted)).toBe(true);
      expect(screen.queryByText(/行情暂时无法加载/)).toBeNull();
      hidden.mockReturnValue(false);
      vi.mocked(api.marketSeries!).mockImplementation(async (code, interval) =>
        series(code, interval),
      );
      await act(async () =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await screen.findByRole("img");
      expect(api.marketSeries).toHaveBeenCalledTimes(4);
    } finally {
      hidden.mockRestore();
    }
  });

  it("switches between a full five-day chart and the latest session without another request", async () => {
    const minute = series("00700.HK", "minute");
    minute.bars = [
      { ...minute.bars[0], time: "2026-09-07 09:30:00", open: null },
      { ...minute.bars[0], time: "2026-09-11 09:30:00" },
      { ...minute.bars[0], time: "2026-09-11 09:31:00" },
    ];
    const api = actions({
      marketSeries: vi.fn(async (code, interval) =>
        interval === "minute" ? minute : series(code, interval),
      ),
    });
    render(
      <MarketPage
        actions={api}
        active
        readOnly={false}
        onResearch={async () => {}}
      />,
    );
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("button", { name: "五日" }));
    await screen.findByRole("img", { name: /五日分时图.*3条记录/ });
    const count = vi.mocked(api.marketSeries!).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "分时" }));
    await screen.findByRole("img", { name: /分时图.*2条记录/ });
    expect(api.marketSeries).toHaveBeenCalledTimes(count);
  });
});
