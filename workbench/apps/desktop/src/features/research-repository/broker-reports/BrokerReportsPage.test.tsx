// Boundary: Renderer tests for broker-report list and reader composition.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import {
  initialBrokerReportPageState,
  initialBrokerReportsState,
  type BrokerReportDownloadActivity,
  type BrokerReportPageState,
  type BrokerReportsState,
} from "../../../state/research-repository/broker-reports/state";
import type { BrokerReportsPageActions } from "./binding";
import { BrokerReportsPage } from "./BrokerReportsPage";

vi.mock("./reader/BrokerReportReader", () => ({
  BrokerReportReader: ({
    downloadActivity,
    initialPosition,
    onBack,
    onPositionChange,
    openProgress,
    report,
    source,
  }: {
    downloadActivity?: BrokerReportDownloadActivity | null;
    initialPosition?: { pageNumber: number; pageOffset: number };
    onBack(): void;
    onPositionChange?(position: { pageNumber: number; pageOffset: number }): void;
    openProgress?: { loaded: number; total: number } | null;
    report: BrokerReportResource;
    source?: { id?: string };
  }) => (
    <div
      data-download-activity={JSON.stringify(downloadActivity)}
      data-initial-position={JSON.stringify(initialPosition)}
      data-open-progress={JSON.stringify(openProgress)}
      data-source-id={source?.id}
      data-testid="broker-reader"
    >
      <span>{report.title}</span>
      <button onClick={onBack} type="button">返回研报列表</button>
      <button onClick={() => onPositionChange?.({ pageNumber: 7, pageOffset: 84 })} type="button">
        记录阅读位置
      </button>
    </div>
  ),
}));

let observerCallbacks: IntersectionObserverCallback[] = [];

beforeEach(() => {
  observerCallbacks = [];
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BrokerReportsPage", () => {
  it("keeps cached reports visible without exposing history diagnostics", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        history: [newest],
        historyPage: page({
          status: "offline",
          failure: failure("broker_history_unavailable"),
        }),
      })}
    />);

    expect(screen.getByText(newest.title)).toBeVisible();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("研报历史暂时无法读取。");
    expect(alert).toHaveTextContent("请稍后重新打开阅读历史。");
    expect(alert).not.toHaveTextContent("broker_history_unavailable message");
    expect(alert).not.toHaveTextContent("raw_broker_history_unavailable");
    expect(alert).not.toHaveTextContent("broker_history_unavailable raw detail");
  });

  it("shows repository recovery guidance, retry, and diagnostics with cached reports", () => {
    const actions = actionMocks();
    render(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest],
        historyPage: page({
          status: "offline",
          failure: {
            ...failure("broker_reports_unavailable"),
            message: "券商研报库暂时不可用。",
            action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
          },
        }),
      })}
    />);

    expect(screen.getByText(newest.title)).toBeVisible();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "broker_reports_unavailable");
    expect(alert).toHaveTextContent("券商研报库暂时不可用。");
    expect(alert).toHaveTextContent("请检查券商研报服务配置；配置完成或服务恢复后重试。");
    expect(alert).not.toHaveTextContent("raw_broker_reports_unavailable");
    expect(alert).not.toHaveTextContent("broker_reports_unavailable raw detail");

    fireEvent.click(screen.getByRole("button", { name: "同步最新研报" }));
    expect(actions.refresh).toHaveBeenCalledOnce();
  });

  it("does not claim cached reports when repository unavailability has no local results", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        history: [],
        historyPage: page({
          status: "offline",
          failure: {
            ...failure("broker_reports_unavailable"),
            message: "券商研报库暂时不可用。",
            action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
          },
        }),
      })}
    />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("券商研报加载失败");
    expect(alert).not.toHaveTextContent("已缓存");
    expect(alert).not.toHaveTextContent("The broker-report repository is unavailable.");
  });

  it("submits cloud search only on Enter or button and clears back to history", () => {
    const actions = actionMocks();
    const { rerender } = render(<BrokerReportsPage actions={actions} state={state()} />);
    const search = screen.getByRole("searchbox", { name: "搜索券商研报" });

    fireEvent.change(search, { target: { value: "  半导体  " } });
    expect(actions.search).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "a" });
    expect(actions.search).not.toHaveBeenCalled();
    fireEvent.submit(search.closest("form")!);
    expect(actions.search).toHaveBeenCalledWith("半导体");

    rerender(<BrokerReportsPage actions={actions} state={state({ query: "半导体" })} />);
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(actions.clearSearch).toHaveBeenCalledOnce();
  });

  it("renders history pagination and status from historyPage", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        history: [newest],
        historyPage: page({
          nextCursor: "local-next",
          source: "localHistory",
          status: "offline",
        }),
      })}
    />);

    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent("仅本机");
    expect(screen.getByRole("button", { name: "加载更早研报" })).toBeVisible();
  });

  it("renders search pagination and status independently from historyPage", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        history: [older],
        historyPage: page({
          nextCursor: "cloud-history-next",
          source: "cloud",
          status: "ready",
        }),
        query: "半导体",
        searchPage: page({
          source: "localHistory",
          status: "offline",
        }),
        searchResults: [newest],
      })}
    />);

    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent("仅本机");
    expect(screen.queryByRole("button", { name: "加载更早研报" }))
      .not.toBeInTheDocument();
  });

  it("renders server order, upload time, bottom pagination, and opens one inline reader", () => {
    const actions = actionMocks();
    render(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest, older],
        historyPage: page({ nextCursor: "next", status: "ready" }),
      })}
    />);

    const rows = screen.getAllByRole("button", { name: /打开研报/u });
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining(newest.title),
      expect.stringContaining(older.title),
    ]);
    expect(rows[0]).toHaveTextContent("2026年7月19日");
    expect(rows[0]).toHaveTextContent("未读");
    fireEvent.click(screen.getByRole("button", { name: "同步最新研报" }));
    expect(actions.refresh).toHaveBeenCalledOnce();
    const loadMore = screen.getByRole("button", { name: "加载更早研报" });
    expect(loadMore.closest(".broker-report-list-viewport")).not.toBeNull();
    fireEvent.click(loadMore);
    expect(actions.loadMore).toHaveBeenCalledOnce();
    fireEvent.click(rows[0]);
    expect(actions.openReport).toHaveBeenCalledWith(newest.id);
  });

  it("returns from the inline reader to the list", () => {
    const actions = actionMocks();
    render(<BrokerReportsPage
      actions={actions}
      state={state({
        activeLoadId: "broker-report-open-1",
        activeReportId: newest.id,
        history: [newest],
        mode: "reader",
        openProgress: {
          loadId: "broker-report-open-1",
          reportId: newest.id,
          receivedBytes: 512,
          totalBytes: newest.sizeBytes,
        },
        historyPage: page({ status: "ready" }),
      })}
    />);

    expect(actions.contentSource).toHaveBeenCalledWith(newest.id, "broker-report-open-1");
    expect(screen.getByTestId("broker-reader")).toHaveAttribute(
      "data-open-progress",
      JSON.stringify({ loaded: 512, total: newest.sizeBytes }),
    );
    fireEvent.click(screen.getByRole("button", { name: "返回研报列表" }));
    expect(actions.closeReader).toHaveBeenCalledOnce();
  });

  it("loads the next page once when the pagination sentinel nears the viewport", async () => {
    const pending = deferred<void>();
    const actions = actionMocks();
    actions.loadMore = vi.fn(() => pending.promise);
    render(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest, older],
        historyPage: page({
          nextCursor: "cloud-next",
          source: "cloud",
          status: "ready",
        }),
      })}
    />);

    expect(observerCallbacks).toHaveLength(1);
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];
    act(() => {
      observerCallbacks[0](intersection, {} as IntersectionObserver);
      observerCallbacks[0](intersection, {} as IntersectionObserver);
    });
    expect(actions.loadMore).toHaveBeenCalledOnce();

    await act(async () => pending.resolve());
    act(() => observerCallbacks[0](intersection, {} as IntersectionObserver));
    expect(actions.loadMore).toHaveBeenCalledTimes(2);
  });

  it("keeps a bounded virtual row workset for 100-plus reports", () => {
    const reports = Array.from({ length: 120 }, (_, index) =>
      report(`v${index}`, `虚拟研报 ${index}`));
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("broker-report-list-viewport") ? 380 : 0;
      });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const viewport = this.closest(".broker-report-list-viewport") as HTMLElement | null;
        const top = this.classList.contains("broker-report-list")
          ? -(viewport?.scrollTop ?? 0)
          : 0;
        return {
          bottom: top,
          height: 0,
          left: 0,
          right: 0,
          top,
          width: 0,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      });

    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({ history: reports, historyPage: page({ status: "ready" }) })}
    />);

    expect(screen.getByRole("list", { name: "券商研报列表" }).tagName).toBe("UL");
    expect(screen.getAllByRole("listitem").length).toBeLessThan(20);
    expect(screen.getAllByRole("button", { name: /打开研报/u }).length).toBeLessThan(20);
    clientHeight.mockRestore();
    rect.mockRestore();
  });

  it("offers one-click reload after leading pages are discarded", () => {
    const actions = actionMocks();
    render(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest],
        historyPage: page({ status: "ready" }),
        historyWindow: {
          discardedLeadingPages: true,
          generation: 6,
          pages: [],
        },
      })}
    />);

    fireEvent.click(screen.getByRole("button", { name: "回到最新一页" }));
    expect(actions.reloadLatest).toHaveBeenCalledOnce();
  });

  it("restores history and search scroll positions independently", () => {
    const actions = actionMocks();
    const view = render(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest],
        historyPage: page({ status: "ready" }),
        historyScrollTop: 180,
      })}
    />);
    const viewport = view.container.querySelector(".broker-report-list-viewport") as HTMLElement;
    expect(viewport.scrollTop).toBe(180);

    view.rerender(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest],
        historyPage: page({ status: "ready" }),
        query: "芯片",
        searchPage: page({ status: "ready" }),
        searchResults: [older],
        searchScrollTop: 40,
      })}
    />);
    expect(viewport.scrollTop).toBe(40);

    view.rerender(<BrokerReportsPage
      actions={actions}
      state={state({
        history: [newest],
        historyPage: page({ status: "ready" }),
        historyScrollTop: 180,
      })}
    />);
    expect(viewport.scrollTop).toBe(180);
  });

  it("shows one compact service status and does not repeat sync results", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        historyPage: page({ status: "ready" }),
        refreshStatus: "completed",
        refreshAcquired: 3,
      })}
    />);

    expect(screen.queryByText("已是最新")).not.toBeInTheDocument();
    expect(screen.queryByText("已同步 3 篇最新研报")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent("服务正常");
  });

  it("does not render an internal list-source label", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({ historyPage: page({ source: "cloud", status: "ready" }) })}
    />);

    expect(screen.queryByText("云端列表")).not.toBeInTheDocument();
  });

  it.each([
    ["idle" as const, null, "连接中"],
    ["offline" as const, null, "仅本机"],
    ["error" as const, "test-error", "加载失败"],
    ["error" as const, "broker_reports_authentication_required", "登录失效"],
  ])("maps %s state to %s", (status, errorCode, message) => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({ historyPage: page({
        status,
        failure: errorCode ? failure(errorCode) : null,
      }) })}
    />);
    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent(message);
  });

  it("keeps the authentication-required status for a refresh failure", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        historyPage: page({ status: "error", failure: null }),
        query: "芯片",
        searchPage: page({ status: "ready", failure: null }),
        refreshFailure: failure("broker_reports_authentication_required"),
        refreshStatus: "failed",
      })}
    />);

    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent("登录失效");
  });

  it("keeps the local-only status for an offline refresh failure", () => {
    render(<BrokerReportsPage
      actions={actionMocks()}
      state={state({
        historyPage: page({ status: "offline", failure: null }),
        query: "芯片",
        searchPage: page({ status: "ready", failure: null }),
        refreshFailure: failure("network_unavailable"),
        refreshStatus: "failed",
      })}
    />);

    expect(screen.getByRole("status", { name: "券商研报状态" }))
      .toHaveTextContent("仅本机");
  });

  it("loads reading history only when its local button opens", async () => {
    const actions = actionMocks();
    render(<BrokerReportsPage
      actions={actions}
      state={state({ historyPage: page({ status: "ready" }) })}
    />);

    expect(actions.loadRecent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "阅读历史" }));
    expect(actions.loadRecent).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "阅读历史" })).toBeVisible();
    });
  });

  it("restores the last PDF position when reopening a report in the same session", () => {
    const actions = actionMocks();
    const readerState = state({
      activeLoadId: "broker-report-open-1",
      activeReportId: newest.id,
      history: [newest],
      historyPage: page({ status: "ready" }),
      mode: "reader",
    });
    const view = render(<BrokerReportsPage actions={actions} state={readerState} />);
    expect(screen.getByTestId("broker-reader")).not.toHaveAttribute("data-initial-position");
    fireEvent.click(screen.getByRole("button", { name: "记录阅读位置" }));

    view.rerender(<BrokerReportsPage actions={actions} state={state({
      history: [newest],
      historyPage: page({ status: "ready" }),
      mode: "list",
    })} />);
    view.rerender(<BrokerReportsPage actions={actions} state={readerState} />);

    expect(screen.getByTestId("broker-reader")).toHaveAttribute(
      "data-initial-position",
      JSON.stringify({ pageNumber: 7, pageOffset: 84 }),
    );
  });

  it("reopens a previously read report even when it is no longer in the loaded page", () => {
    render(
      <BrokerReportsPage
        actions={actionMocks()}
        state={state({
          activeLoadId: "broker-report-open-2",
          activeReportId: older.id,
          history: [],
          historyPage: page({ status: "ready" }),
          mode: "reader",
          recentlyRead: [older],
        })}
      />,
    );

    expect(screen.getByTestId("broker-reader")).toHaveTextContent(older.title);
  });

  it("passes only the active report download activity to a reopened reader", () => {
    const actions = actionMocks();
    const listState = state({
      downloadByReport: {
        [newest.id]: {
          status: "running",
          receivedBytes: 512,
          totalBytes: newest.sizeBytes,
        },
        [older.id]: { status: "failed", failure: failure("download_failed") },
      },
      history: [newest, older],
      historyPage: page({ status: "ready" }),
    });
    const view = render(<BrokerReportsPage actions={actions} state={listState} />);

    view.rerender(<BrokerReportsPage actions={actions} state={{
      ...listState,
      activeLoadId: "broker-report-open-3",
      activeReportId: newest.id,
      mode: "reader",
    }} />);

    expect(screen.getByTestId("broker-reader")).toHaveAttribute(
      "data-download-activity",
      JSON.stringify(listState.downloadByReport[newest.id]),
    );
  });
});

function failure(code: string): AppFailure {
  return {
    status: 503,
    code,
    message: `${code} message`,
    action: `Retry ${code}.`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      rawAction: null,
    },
  };
}

const newest = report("a", "最新研报");
const older = report("b", "较早研报");

function actionMocks(): BrokerReportsPageActions {
  return {
    clearSearch: vi.fn(),
    closeReader: vi.fn(),
    contentSource: vi.fn((reportId: string, loadId: string) => ({
      id: `${reportId}#${loadId}`,
      url: "",
      httpHeaders: {},
    })),
    download: vi.fn(),
    loadRecent: vi.fn(),
    loadMoreRecent: vi.fn(),
    loadMore: vi.fn(),
    reloadLatest: vi.fn(),
    markRead: vi.fn(),
    openReport: vi.fn(),
    refresh: vi.fn(),
    search: vi.fn(),
    setScrollTop: vi.fn(),
  };
}

function state(overrides: Partial<BrokerReportsState> = {}): BrokerReportsState {
  return { ...initialBrokerReportsState(), ...overrides };
}

function page(overrides: Partial<BrokerReportPageState> = {}): BrokerReportPageState {
  return { ...initialBrokerReportPageState(), ...overrides };
}

function report(
  suffix: string,
  title: string,
): BrokerReportResource {
  return {
    id: `rh_${suffix.repeat(64)}`,
    title,
    institution: "示例证券",
    author: "研究员",
    reportDate: "20260719",
    tsCode: "000001.SZ",
    securityName: "示例公司",
    industryName: "半导体",
    reportType: "行业研究",
    sizeBytes: 1024,
    contentVersion: `cv_${suffix.repeat(64)}`,
    readAtMs: null,
    lastReadAtMs: null,
    downloadState: "notDownloaded",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

class IntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];

  constructor(callback: IntersectionObserverCallback) {
    observerCallbacks.push(callback);
  }

  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  unobserve(): void {}
}
