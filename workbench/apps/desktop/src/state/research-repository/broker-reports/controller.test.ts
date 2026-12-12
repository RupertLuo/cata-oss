import { describe, expect, it, vi } from "vitest";

import type {
  BrokerReportPageResource,
  BrokerReportResource,
} from "../../../local-backend/research-repository/broker-reports/contracts";
import type { BrokerReportsClient } from "../../../local-backend/research-repository/broker-reports";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createWorkbenchStore } from "../../workbench-store";
import { BrokerReportsController } from "./controller";
import { initialBrokerReportsState } from "./state";

const newest = report("a");
const older = report("b");
const cloudPage = (
  data: BrokerReportResource[],
  nextCursor: string | null = null,
): BrokerReportPageResource => ({ data, nextCursor, source: "cloud" });
const localPage = (
  data: BrokerReportResource[],
  nextCursor: string | null = null,
): BrokerReportPageResource => ({ data, nextCursor, source: "localHistory" });

describe("BrokerReportsController", () => {
  it("finds related metadata without replacing the repository view and rejects results after invalidation", async () => {
    const pending = deferred<BrokerReportPageResource>();
    const search = vi.fn().mockResolvedValueOnce(cloudPage([newest])).mockReturnValueOnce(pending.promise);
    const { controller, store } = setup({ search });
    const before = store.getState().researchRepository.brokerReports;
    const abort = new AbortController();
    expect(await controller.findReports("腾讯", abort.signal)).toEqual(cloudPage([newest]));
    expect(search).toHaveBeenCalledWith("腾讯", undefined, 50, abort.signal);
    expect(store.getState().researchRepository.brokerReports).toBe(before);
    const stale = controller.findReports("茅台", abort.signal);
    const rejected = expect(stale).rejects.toMatchObject({ name: "AbortError" });
    controller.invalidate();
    pending.resolve(cloudPage([newest]));
    await rejected;
  });

  it("settles in-flight work on invalidation and clears account data on hard reset", async () => {
    const history = deferred<BrokerReportPageResource>();
    const refresh = deferred<{ acquired: number; nextCursor: string | null; source: "cloud" }>();
    const download = deferred<BrokerReportResource>();
    const { controller, store } = setup({
      history: vi.fn(() => history.promise),
      refresh: vi.fn(() => refresh.promise),
      download: vi.fn(() => download.promise),
    });
    store.setState((state) => ({
      researchRepository: {
        ...state.researchRepository,
        brokerReports: {
          ...state.researchRepository.brokerReports,
          history: [newest],
          historyPage: {
            ...state.researchRepository.brokerReports.historyPage,
            failure: appFailure("old_history_failure"),
          },
        },
      },
    }));

    const loading = controller.load();
    const refreshing = controller.refresh();
    const downloading = controller.download(newest.id);
    controller.invalidate();

    const invalidated = store.getState().researchRepository.brokerReports;
    expect(invalidated.history).toEqual([newest]);
    expect(invalidated.historyPage.status).toBe("idle");
    expect(invalidated.historyPage.failure?.code).toBe("old_history_failure");
    expect(invalidated.refreshStatus).toBe("idle");
    expect(invalidated.loadVersion).toBe(1);
    expect(invalidated.downloadByReport[newest.id]).toBeUndefined();

    controller.hardReset();
    expect(store.getState().researchRepository.brokerReports)
      .toEqual(initialBrokerReportsState());

    history.resolve(cloudPage([]));
    refresh.resolve({ acquired: 0, nextCursor: null, source: "cloud" });
    download.resolve(newest);
    await Promise.all([loading, refreshing, downloading]);
    expect(store.getState().researchRepository.brokerReports)
      .toEqual(initialBrokerReportsState());
  });

  it("keeps page and refresh failures visible until their matching success", async () => {
    const historyFailure = diagnosticFailure("broker_history_failed_once");
    const refreshFailure = diagnosticFailure("broker_refresh_failed_once");
    const nextHistory = deferred<BrokerReportPageResource>();
    const nextRefresh = deferred<{ acquired: number; nextCursor: string | null; source: "cloud" }>();
    const { controller, store, brokerReports } = setup({
      history: vi.fn()
        .mockRejectedValueOnce(historyFailure)
        .mockReturnValueOnce(nextHistory.promise)
        .mockResolvedValue(cloudPage([])),
      refresh: vi.fn()
        .mockRejectedValueOnce(refreshFailure)
        .mockReturnValueOnce(nextRefresh.promise),
    });

    await expect(controller.load()).rejects.toBe(historyFailure);
    const load = controller.load();
    expect(store.getState().researchRepository.brokerReports.historyPage.failure?.code)
      .toBe("broker_history_failed_once");
    nextHistory.resolve(cloudPage([]));
    await load;
    expect(store.getState().researchRepository.brokerReports.historyPage.failure).toBeNull();

    await expect(controller.refresh()).rejects.toBe(refreshFailure);
    const refresh = controller.refresh();
    expect(store.getState().researchRepository.brokerReports.refreshFailure?.code)
      .toBe("broker_refresh_failed_once");
    nextRefresh.resolve({ acquired: 0, nextCursor: null, source: "cloud" });
    await refresh;
    expect(store.getState().researchRepository.brokerReports.refreshFailure).toBeNull();
    expect(brokerReports.history).toHaveBeenCalledTimes(3);
  });

  it("presents repository unavailability without dropping cached history or diagnostics", async () => {
    const unavailable = new LocalApiError(503, {
      code: "broker_reports_unavailable",
      message: "The broker-report repository is unavailable.",
      action: "Check the cloud service configuration and retry.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "repository_not_configured",
        rawMessage: "Broker report repository is not configured.",
        rawAction: "Configure the repository.",
      },
    });
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([newest]))
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(localPage([newest, older]));
    const { controller, store } = setup({ history });
    await controller.load();

    await expect(controller.load()).rejects.toBe(unavailable);

    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      history: [newest],
      historyPage: {
        status: "offline",
        failure: {
          status: 503,
          code: "broker_reports_unavailable",
          message: "券商研报库暂时不可用。",
          action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
          retryable: true,
          diagnostic: {
            source: "local-core",
            rawCode: "repository_not_configured",
            rawMessage: "Broker report repository is not configured.",
            rawAction: "Configure the repository.",
          },
        },
      },
    });

    await controller.load();
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      history: [newest, older],
      historyPage: { status: "ready", failure: null },
    });
  });

  it("retains full history and per-report download failures without cross-clearing", async () => {
    const historyFailure = diagnosticFailure("broker_history_unavailable");
    const downloadFailure = diagnosticFailure("broker_download_unavailable");
    const { controller, store } = setup({
      history: vi.fn().mockRejectedValue(historyFailure),
      download: vi.fn().mockRejectedValue(downloadFailure),
    });

    await expect(controller.load()).rejects.toBe(historyFailure);
    expect(store.getState().researchRepository.brokerReports.historyPage.failure)
      .toMatchObject({
        code: "broker_history_unavailable",
        diagnostic: { rawCode: "raw_broker_history_unavailable" },
      });

    await expect(controller.download(newest.id)).rejects.toBe(downloadFailure);
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({
        status: "failed",
        failure: {
          code: "broker_download_unavailable",
          diagnostic: { rawCode: "raw_broker_download_unavailable" },
        },
      });
    expect(store.getState().researchRepository.brokerReports.historyPage.failure?.code)
      .toBe("broker_history_unavailable");
  });

  it("loads and appends recent reports with a local cursor", async () => {
    const newestRead = { ...newest, readAtMs: 100, lastReadAtMs: 200 };
    const olderRead = { ...older, readAtMs: 50, lastReadAtMs: 100 };
    const { controller, store, brokerReports } = setup({
      recent: vi.fn()
        .mockResolvedValueOnce(localPage([newestRead], "recent-next"))
        .mockResolvedValueOnce(localPage([olderRead])),
    });

    await controller.loadRecent();
    await controller.loadMoreRecent();

    expect(brokerReports.recent).toHaveBeenNthCalledWith(
      1,
      undefined,
      10,
      expect.any(AbortSignal),
    );
    expect(brokerReports.recent).toHaveBeenNthCalledWith(
      2,
      "recent-next",
      10,
      expect.any(AbortSignal),
    );
    expect(brokerReports.history).not.toHaveBeenCalled();
    expect(brokerReports.refresh).not.toHaveBeenCalled();
    expect(store.getState().researchRepository.brokerReports.recentlyRead)
      .toEqual([newestRead, olderRead]);
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      nextRecentCursor: null,
      recentStatus: "ready",
    });
  });

  it("loads local history and refreshes from cloud before reloading history", async () => {
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([newest], "next"))
      .mockResolvedValueOnce(localPage([newest, older]));
    const refresh = vi.fn().mockResolvedValue({
      acquired: 1,
      nextCursor: "cloud-next",
      source: "cloud",
    });
    const { controller, store } = setup({ history, refresh });

    await controller.load();
    await controller.refresh();

    expect(refresh).toHaveBeenCalledWith("request-broker-reports-refresh");
    expect(history).toHaveBeenCalledTimes(2);
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      history: [newest, older],
      historyPage: {
        nextCursor: "cloud-next",
        source: "cloud",
        status: "ready",
        failure: null,
      },
      refreshAcquired: 1,
      refreshStatus: "completed",
    });
  });

  it("labels a successful local fallback as offline instead of already latest", async () => {
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      refresh: vi.fn().mockResolvedValue({
        acquired: 0,
        nextCursor: null,
        source: "localHistory",
      }),
    });

    await controller.refresh();

    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      history: [newest],
      historyPage: {
        nextCursor: null,
        source: "localHistory",
        status: "offline",
        failure: null,
      },
      refreshStatus: "completed",
    });
  });

  it("appends and de-duplicates cloud load-more results", async () => {
    const { controller, store, brokerReports } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest], "local-next")),
      refresh: vi.fn().mockResolvedValue({
        acquired: 0,
        nextCursor: "cloud-next",
        source: "cloud",
      }),
      loadMore: vi.fn().mockResolvedValue(cloudPage([newest, older])),
    });
    await controller.load();
    await controller.refresh();

    await controller.loadMore();

    expect(brokerReports.loadMore).toHaveBeenCalledWith(
      "cloud-next",
      "request-broker-reports-load-more",
    );
    expect(store.getState().researchRepository.brokerReports.history).toEqual([newest, older]);
  });

  it("caps history at five explicit pages and reloads the latest first page", async () => {
    const reports = Array.from({ length: 7 }, (_, index) => report(String(index)));
    const pages = [
      localPage([reports[0], reports[6]], "cursor-1"),
      localPage([reports[6], reports[1]], "cursor-2"),
      localPage([reports[6], reports[2]], "cursor-3"),
      localPage([reports[3]], "cursor-4"),
      localPage([reports[4]], "cursor-5"),
      localPage([reports[5]], "cursor-6"),
      localPage([newest], "latest-next"),
    ];
    const { controller, store } = setup({
      history: vi.fn().mockImplementation(() => Promise.resolve(pages.shift()!)),
    });

    await controller.load();
    controller.openReport(reports[0].id);
    for (let index = 0; index < 5; index += 1) await controller.loadMore();

    const capped = store.getState().researchRepository.brokerReports;
    expect(capped.historyWindow).toMatchObject({
      discardedLeadingPages: true,
      generation: 6,
    });
    expect(capped.historyWindow.pages).toHaveLength(5);
    expect(capped.historyWindow.pages.map((page) => page.cursor))
      .toEqual(["cursor-1", "cursor-2", "cursor-3", "cursor-4", "cursor-5"]);
    expect(capped.historyWindow.pages.every((page) => page.source === "localHistory"))
      .toBe(true);
    expect(capped.history.map((item) => item.id))
      .toEqual([...new Set(capped.history.map((item) => item.id))]);
    expect(capped.history).not.toContainEqual(reports[0]);
    expect(capped).toMatchObject({
      activeReportId: reports[0].id,
      activeReportSnapshot: reports[0],
      mode: "reader",
    });

    controller.setScrollTop(500);
    await controller.reloadLatest();
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      activeReportSnapshot: reports[0],
      history: [newest],
      historyScrollTop: 0,
      historyWindow: { discardedLeadingPages: false, pages: [{ cursor: null }] },
      mode: "reader",
    });
  });

  it("rejects a repeated append cursor without moving or evicting the history window", async () => {
    const reports = Array.from({ length: 6 }, (_, index) => report(`p${index}`));
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([reports[0]], "cursor-1"))
      .mockResolvedValueOnce(localPage([reports[1]], "cursor-2"))
      .mockResolvedValueOnce(localPage([reports[2]], "cursor-3"))
      .mockResolvedValueOnce(localPage([reports[3]], "cursor-4"))
      .mockResolvedValueOnce(localPage([reports[4]], "cursor-5"))
      .mockResolvedValueOnce(localPage([reports[5]], "cursor-5"));
    const { controller, store } = setup({ history });

    await controller.load();
    for (let index = 1; index < 5; index += 1) await controller.loadMore();
    const before = store.getState().researchRepository.brokerReports;
    const historyBefore = before.history;
    const windowBefore = before.historyWindow;

    await expect(controller.loadMore()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });

    const after = store.getState().researchRepository.brokerReports;
    expect(after.history).toBe(historyBefore);
    expect(after.historyWindow).toBe(windowBefore);
    expect(after.historyWindow.pages.map((page) => page.cursor))
      .toEqual([null, "cursor-1", "cursor-2", "cursor-3", "cursor-4"]);
  });

  it("caps the current search independently with page metadata", async () => {
    const results = Array.from({ length: 6 }, (_, index) => report(`s${index}`));
    const search = vi.fn()
      .mockResolvedValueOnce(cloudPage([results[0]], "search-1"))
      .mockResolvedValueOnce(cloudPage([results[1]], "search-2"))
      .mockResolvedValueOnce(cloudPage([results[2]], "search-3"))
      .mockResolvedValueOnce(cloudPage([results[3]], "search-4"))
      .mockResolvedValueOnce(cloudPage([results[4]], "search-5"))
      .mockResolvedValueOnce(cloudPage([results[5]], "search-6"));
    const { controller, store } = setup({ search });

    await controller.search("芯片");
    for (let index = 0; index < 5; index += 1) await controller.loadMore();

    const state = store.getState().researchRepository.brokerReports;
    expect(state.historyWindow.pages).toHaveLength(0);
    expect(state.searchWindow.pages).toHaveLength(5);
    expect(state.searchWindow).toMatchObject({ discardedLeadingPages: true, generation: 6 });
    expect(state.searchWindow.pages[0]).toMatchObject({
      cursor: "search-1",
      generation: 2,
      source: "cloud",
    });
    expect(state.searchResults).toEqual(results.slice(1));
  });

  it("uses the local history route for a local pagination cursor", async () => {
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([newest], "local-next"))
      .mockResolvedValueOnce(localPage([older]));
    const { controller, store, brokerReports } = setup({ history });
    await controller.load();

    await controller.loadMore();

    expect(history).toHaveBeenLastCalledWith(
      "local-next",
      50,
      expect.any(AbortSignal),
    );
    expect(brokerReports.loadMore).not.toHaveBeenCalled();
    expect(store.getState().researchRepository.brokerReports.history).toEqual([newest, older]);
  });

  it("keeps local history untouched while searching and exposes fallback source", async () => {
    const searchResult = report("c");
    const { controller, store, brokerReports } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest, older])),
      search: vi.fn().mockResolvedValue(localPage([searchResult], "search-next")),
    });
    await controller.load();

    await controller.search("  半导体  ");
    expect(brokerReports.search).toHaveBeenCalledWith(
      "半导体",
      undefined,
      50,
      expect.any(AbortSignal),
    );
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      query: "半导体",
      history: [newest, older],
      searchResults: [searchResult],
      searchPage: {
        nextCursor: "search-next",
        source: "localHistory",
        status: "offline",
        failure: null,
      },
    });

    controller.clearSearch();
    expect(store.getState().researchRepository.brokerReports.history).toEqual([newest, older]);
  });

  it("isolates history and search scroll positions and resets each replacement", async () => {
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      search: vi.fn().mockResolvedValue(cloudPage([older])),
    });
    await controller.load();
    controller.setScrollTop(320);

    await controller.search("半导体");
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      historyScrollTop: 320,
      searchScrollTop: 0,
    });
    controller.setScrollTop(640);
    controller.clearSearch();
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      historyScrollTop: 320,
      searchScrollTop: 0,
    });

    await controller.refresh();
    expect(store.getState().researchRepository.brokerReports.historyScrollTop).toBe(0);
    await controller.search("芯片");
    expect(store.getState().researchRepository.brokerReports.searchScrollTop).toBe(0);
  });

  it("retains same-query cached results when a retry is unavailable", async () => {
    const cached = report("c");
    const unavailable = new LocalApiError(503, {
      code: "broker_reports_unavailable",
      message: "The broker-report repository is unavailable.",
      action: "Check the cloud service configuration and retry.",
    });
    const search = vi.fn()
      .mockResolvedValueOnce(cloudPage([cached]))
      .mockRejectedValueOnce(unavailable);
    const { controller, store } = setup({ search });
    await controller.search("半导体");

    await expect(controller.search("  半导体  ")).rejects.toBe(unavailable);

    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      query: "半导体",
      searchResults: [cached],
      searchPage: {
        status: "offline",
        failure: {
          code: "broker_reports_unavailable",
          message: "券商研报库暂时不可用。",
          action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
        },
      },
    });
  });

  it("keeps the cloud history continuation after a local search fallback", async () => {
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([newest], "initial-local"))
      .mockResolvedValueOnce(localPage([newest]));
    const loadMore = vi.fn().mockResolvedValue(cloudPage([older]));
    const { controller, brokerReports } = setup({
      history,
      refresh: vi.fn().mockResolvedValue({
        acquired: 0,
        nextCursor: "cloud-next",
        source: "cloud",
      }),
      search: vi.fn().mockResolvedValue(localPage([report("c")])),
      loadMore,
    });

    await controller.load();
    await controller.refresh();
    await controller.search("半导体");
    controller.clearSearch();
    await controller.loadMore();

    expect(loadMore).toHaveBeenCalledWith(
      "cloud-next",
      "request-broker-reports-load-more",
    );
    expect(history).toHaveBeenCalledTimes(2);
    expect(brokerReports.loadMore).toHaveBeenCalledOnce();
  });

  it("keeps the local history continuation after a cloud search", async () => {
    const history = vi.fn()
      .mockResolvedValueOnce(localPage([newest], "local-next"))
      .mockResolvedValueOnce(localPage([older]));
    const { controller, brokerReports } = setup({
      history,
      search: vi.fn().mockResolvedValue(cloudPage([report("c")])),
    });

    await controller.load();
    await controller.search("半导体");
    controller.clearSearch();
    await controller.loadMore();

    expect(history).toHaveBeenLastCalledWith(
      "local-next",
      50,
      expect.any(AbortSignal),
    );
    expect(brokerReports.loadMore).not.toHaveBeenCalled();
  });

  it("keeps history request state while search loads and fails", async () => {
    const pending = deferred<BrokerReportPageResource>();
    const search = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "broker_reports_cloud_unavailable",
        message: "unavailable",
      }));
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest], "local-next")),
      search,
    });
    await controller.load();
    const before = store.getState().researchRepository.brokerReports.historyPage;

    const first = controller.search("半导体");
    expect(store.getState().researchRepository.brokerReports.historyPage).toEqual(before);
    pending.resolve(cloudPage([older]));
    await first;
    await expect(controller.search("芯片")).rejects.toBeInstanceOf(LocalApiError);

    expect(store.getState().researchRepository.brokerReports.historyPage).toEqual(before);
    expect(store.getState().researchRepository.brokerReports.searchPage).toMatchObject({
      status: "offline",
      failure: { code: "broker_reports_cloud_unavailable" },
    });
  });

  it("aborts the previous history request and ignores its stale response", async () => {
    const first = deferred<BrokerReportPageResource>();
    const history = vi.fn()
      .mockImplementationOnce((_before, _limit, signal: AbortSignal) => {
        signal.addEventListener("abort", () => undefined);
        return first.promise;
      })
      .mockResolvedValueOnce(localPage([newest]));
    const { controller, store } = setup({ history });

    const stale = controller.load();
    await controller.load();
    first.resolve(localPage([older]));
    await stale;

    expect(history.mock.calls[0][2].aborted).toBe(true);
    expect(store.getState().researchRepository.brokerReports.history).toEqual([newest]);
  });

  it("marks a report read only when asked and updates the single recent source", async () => {
    const read = { ...newest, readAtMs: 100, lastReadAtMs: 100 };
    const { controller, store, brokerReports } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      markRead: vi.fn().mockResolvedValue(read),
    });
    await controller.load();
    controller.openReport(newest.id);
    expect(brokerReports.markRead).not.toHaveBeenCalled();

    await controller.markRead(newest.id);

    expect(brokerReports.markRead).toHaveBeenCalledWith(
      newest.id,
      "request-broker-report-read",
    );
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      history: [read],
      recentlyRead: [read],
    });
  });

  it("isolates open progress to the active report and load", async () => {
    const { controller, store, brokerReports } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest, older])),
    });
    await controller.load();

    controller.openReport(newest.id);
    const activeLoadId = "request-broker-report-open";
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      mode: "reader",
      activeReportId: newest.id,
      activeLoadId,
      openProgress: null,
    });
    controller.contentSource(newest.id, activeLoadId);
    expect(brokerReports.contentSource).toHaveBeenCalledWith(newest.id, activeLoadId);

    controller.handleOpenProgress({
      loadId: activeLoadId,
      reportId: newest.id,
      receivedBytes: 512,
      totalBytes: newest.sizeBytes,
    });
    expect(store.getState().researchRepository.brokerReports.openProgress).toEqual({
      loadId: activeLoadId,
      reportId: newest.id,
      receivedBytes: 512,
      totalBytes: newest.sizeBytes,
    });

    for (const payload of [
      {
        loadId: "stale-load",
        reportId: newest.id,
        receivedBytes: 768,
        totalBytes: newest.sizeBytes,
      },
      {
        loadId: activeLoadId,
        reportId: older.id,
        receivedBytes: 768,
        totalBytes: older.sizeBytes,
      },
      {
        loadId: activeLoadId,
        reportId: newest.id,
        receivedBytes: newest.sizeBytes + 1,
        totalBytes: newest.sizeBytes,
      },
    ]) {
      controller.handleOpenProgress(payload);
    }
    expect(store.getState().researchRepository.brokerReports.openProgress?.receivedBytes)
      .toBe(512);

    controller.closeReader();
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      mode: "list",
      activeReportId: null,
      activeLoadId: null,
      openProgress: null,
    });
  });

  it("does not let open progress move backwards", async () => {
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
    });
    await controller.load();
    controller.openReport(newest.id);

    for (const receivedBytes of [768, 512]) {
      controller.handleOpenProgress({
        loadId: "request-broker-report-open",
        reportId: newest.id,
        receivedBytes,
        totalBytes: newest.sizeBytes,
      });
    }

    expect(store.getState().researchRepository.brokerReports.openProgress?.receivedBytes)
      .toBe(768);
  });

  it("updates current download state without changing reader or scroll state", async () => {
    const downloaded = { ...newest, downloadState: "current" as const };
    const { controller, store, brokerReports } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      download: vi.fn().mockResolvedValue(downloaded),
    });
    await controller.load();
    controller.setScrollTop(384);
    controller.openReport(newest.id);

    await controller.download(newest.id);

    expect(brokerReports.download).toHaveBeenCalledWith(
      newest.id,
      "request-broker-report-download",
    );
    expect(store.getState().researchRepository.brokerReports).toMatchObject({
      mode: "reader",
      activeReportId: newest.id,
      historyScrollTop: 384,
      history: [downloaded],
    });
  });

  it("reuses one in-flight download for the same report across reader navigation", async () => {
    const pending = deferred<BrokerReportResource>();
    const downloaded = { ...newest, downloadState: "current" as const };
    const download = vi.fn().mockReturnValue(pending.promise);
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      download,
    });
    await controller.load();
    controller.openReport(newest.id);

    const first = controller.download(newest.id);
    const second = controller.download(newest.id);

    expect(second).toBe(first);
    expect(download).toHaveBeenCalledOnce();
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toEqual({
        status: "running",
        receivedBytes: 0,
        totalBytes: newest.sizeBytes,
      });

    controller.closeReader();
    controller.openReport(newest.id);
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({ status: "running" });

    pending.resolve(downloaded);
    await expect(first).resolves.toEqual(downloaded);
    await expect(second).resolves.toEqual(downloaded);
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toBeUndefined();
    expect(store.getState().researchRepository.brokerReports.history).toEqual([downloaded]);
  });

  it("isolates concurrent download progress and ignores invalid events", async () => {
    const pendingA = deferred<BrokerReportResource>();
    const pendingB = deferred<BrokerReportResource>();
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest, older])),
      download: vi.fn((reportId: string) =>
        reportId === newest.id ? pendingA.promise : pendingB.promise),
    });
    await controller.load();

    const first = controller.download(newest.id);
    const second = controller.download(older.id);
    controller.handleDownloadProgress({
      reportId: newest.id,
      receivedBytes: 512,
      totalBytes: newest.sizeBytes,
    });
    controller.handleDownloadProgress({
      reportId: older.id,
      receivedBytes: 256,
      totalBytes: older.sizeBytes,
    });

    expect(store.getState().researchRepository.brokerReports.downloadByReport)
      .toMatchObject({
        [newest.id]: {
          status: "running",
          receivedBytes: 512,
          totalBytes: newest.sizeBytes,
        },
        [older.id]: {
          status: "running",
          receivedBytes: 256,
          totalBytes: older.sizeBytes,
        },
      });

    for (const payload of [
      { reportId: newest.id, receivedBytes: -1, totalBytes: newest.sizeBytes },
      { reportId: newest.id, receivedBytes: 512.5, totalBytes: newest.sizeBytes },
      { reportId: newest.id, receivedBytes: 1025, totalBytes: newest.sizeBytes },
      { reportId: newest.id, receivedBytes: 768, totalBytes: newest.sizeBytes + 1 },
      { reportId: newest.id, receivedBytes: 256, totalBytes: newest.sizeBytes },
      { reportId: report("z").id, receivedBytes: 128, totalBytes: 1024 },
    ]) {
      controller.handleDownloadProgress(payload);
    }
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({ status: "running", receivedBytes: 512 });

    pendingA.resolve({ ...newest, downloadState: "current" });
    await first;
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toBeUndefined();
    expect(store.getState().researchRepository.brokerReports.downloadByReport[older.id])
      .toMatchObject({ status: "running", receivedBytes: 256 });
    controller.handleDownloadProgress({
      reportId: newest.id,
      receivedBytes: 768,
      totalBytes: newest.sizeBytes,
    });
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toBeUndefined();

    pendingB.resolve({ ...older, downloadState: "current" });
    await second;
  });

  it("keeps failure on one report visible while retrying until success", async () => {
    const retry = deferred<BrokerReportResource>();
    const failure = new Error("download failed");
    const download = vi.fn()
      .mockRejectedValueOnce(failure)
      .mockReturnValueOnce(retry.promise);
    const { controller, store } = setup({
      history: vi.fn().mockResolvedValue(localPage([newest])),
      download,
    });
    await controller.load();

    await expect(controller.download(newest.id)).rejects.toBe(failure);
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({ status: "failed", failure: { code: "broker_report_download_failed" } });
    controller.handleDownloadProgress({
      reportId: newest.id,
      receivedBytes: 512,
      totalBytes: newest.sizeBytes,
    });
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({ status: "failed", failure: { code: "broker_report_download_failed" } });

    const retried = controller.download(newest.id);
    expect(store.getState().researchRepository.brokerReports.downloadByReport[newest.id])
      .toMatchObject({
        status: "running",
        receivedBytes: 0,
        totalBytes: newest.sizeBytes,
        failure: { code: "broker_report_download_failed" },
      });
    expect(download).toHaveBeenCalledTimes(2);

    retry.resolve({ ...newest, downloadState: "current" });
    await retried;
  });
});

function diagnosticFailure(code: string): LocalApiError {
  return new LocalApiError(503, {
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
  });
}

function appFailure(code: string) {
  return {
    action: "Retry.",
    code,
    diagnostic: null,
    message: `${code} message`,
    retryable: true,
    status: 503,
  };
}

function setup(overrides: Record<string, unknown> = {}) {
  const brokerReports = {
    history: vi.fn().mockResolvedValue(localPage([])),
    recent: vi.fn().mockResolvedValue(localPage([])),
    refresh: vi.fn().mockResolvedValue({ acquired: 0, nextCursor: null, source: "cloud" }),
    loadMore: vi.fn().mockResolvedValue(cloudPage([])),
    search: vi.fn().mockResolvedValue(cloudPage([])),
    download: vi.fn(),
    markRead: vi.fn(),
    contentSource: vi.fn((id: string, loadId: string) => ({
      id: `${id}#${loadId}`,
      url: `http://127.0.0.1/${id}`,
      httpHeaders: { Authorization: "Bearer capability" },
    })),
    ...overrides,
  };
  const client = brokerReports as unknown as BrokerReportsClient;
  const store = createWorkbenchStore();
  const controller = new BrokerReportsController(
    client,
    store,
    (prefix) => `request-${prefix}`,
  );
  return { brokerReports, client, controller, store };
}

function report(suffix: string): BrokerReportResource {
  return {
    id: `rh_${suffix.repeat(64)}`,
    title: `研报 ${suffix}`,
    reportDate: "20260719",
    institution: "示例证券",
    author: "研究员",
    reportType: "行业研究",
    tsCode: "000001.SZ",
    securityName: "示例公司",
    industryName: "半导体",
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
