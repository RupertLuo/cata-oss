import type {
  BrokerReportPageResource,
  BrokerReportPdfSource,
  BrokerReportResource,
} from "../../../local-backend/research-repository/broker-reports/contracts";
import type { AccountSnapshot } from "../../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type { BrokerReportsClient } from "../../../local-backend/research-repository/broker-reports";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createRequestId } from "../../../local-backend/request-id";
import type { WorkbenchStore } from "../../workbench-store";
import {
  initialBrokerReportsState,
  initialBrokerReportPageState,
  initialBrokerReportPageWindow,
  BROKER_REPORT_PAGE_LIMIT,
  BROKER_REPORT_PAGE_SIZE,
  type BrokerReportLoadedPage,
  type BrokerReportPageState,
  type BrokerReportPageWindow,
  type BrokerReportsState,
} from "./state";

type RequestIdFactory = (prefix: string) => string;

interface ControllerEpoch {
  lifecycle: object;
  account: string;
  serviceInstanceId: string | null;
}

export class BrokerReportsController {
  readonly #client: BrokerReportsClient;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  #historyGeneration = 0;
  #historyAbort: AbortController | null = null;
  #recentGeneration = 0;
  #recentAbort: AbortController | null = null;
  #searchGeneration = 0;
  #searchAbort: AbortController | null = null;
  #refreshOwner: object | null = null;
  readonly #downloads = new Map<string, Promise<BrokerReportResource>>();
  readonly #downloadOwners = new Map<string, object>();
  readonly #readOwners = new Map<string, object>();
  #lifecycleEpoch: object = {};

  constructor(
    client: BrokerReportsClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.#client = client;
    this.#store = store;
    this.#requestId = requestId;
  }

  invalidate(): void {
    this.#lifecycleEpoch = {};
    this.#historyGeneration += 1;
    this.#historyAbort?.abort();
    this.#historyAbort = null;
    this.#recentGeneration += 1;
    this.#recentAbort?.abort();
    this.#recentAbort = null;
    this.#searchGeneration += 1;
    this.#searchAbort?.abort();
    this.#searchAbort = null;
    this.#refreshOwner = null;
    this.#downloads.clear();
    this.#downloadOwners.clear();
    this.#readOwners.clear();
    this.#update((state) => ({
      ...state,
      loadVersion: state.loadVersion + 1,
      historyPage: settlePage(state.historyPage),
      recentStatus: state.recentStatus === "loading" ? "idle" : state.recentStatus,
      refreshStatus: state.refreshStatus === "running" ? "idle" : state.refreshStatus,
      searchPage: settlePage(state.searchPage),
      downloadByReport: Object.fromEntries(
        Object.entries(state.downloadByReport)
          .filter(([, activity]) => activity.status !== "running"),
      ),
      openProgress: null,
    }));
  }

  hardReset(): void {
    this.invalidate();
    this.#update(() => initialBrokerReportsState());
  }

  load(): Promise<void> {
    return this.#loadHistory(false);
  }

  /** Read related metadata without replacing the repository's search or reader state. */
  async findReports(query: string, signal?: AbortSignal): Promise<BrokerReportPageResource> {
    const epoch = this.#epoch();
    signal?.throwIfAborted();
    const page = await this.#client.search(query, undefined, 50, signal);
    if (signal?.aborted || !this.#epochIsCurrent(epoch)) {
      throw new DOMException("Report lookup is no longer active.", "AbortError");
    }
    return page;
  }

  reloadLatest(): Promise<void> {
    const state = this.#state();
    return state.query ? this.search(state.query) : this.#loadHistory(false);
  }

  async loadRecent(): Promise<void> {
    this.#recentAbort?.abort();
    const abort = new AbortController();
    this.#recentAbort = abort;
    const generation = ++this.#recentGeneration;
    const epoch = this.#epoch();
    this.#update((state) => ({
      ...state,
      recentStatus: "loading",
    }));
    try {
      const page = await this.#client.recent(undefined, 10, abort.signal);
      if (!this.#isCurrentRecent(generation, epoch)) return;
      this.#update((state) => ({
        ...state,
        recentlyRead: page.data,
        nextRecentCursor: page.nextCursor,
        recentStatus: "ready",
        recentFailure: null,
      }));
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentRecent(generation, epoch)) return;
      this.#update((state) => ({
        ...state,
        recentStatus: "error",
        recentFailure: brokerFailure(
          error,
          "broker_reports_recent_failed",
          "Broker report reading history could not be loaded.",
          "Retry loading reading history.",
        ),
      }));
      throw error;
    } finally {
      if (this.#recentAbort === abort) this.#recentAbort = null;
    }
  }

  async loadMoreRecent(): Promise<void> {
    const before = this.#state();
    if (!before.nextRecentCursor || before.recentStatus === "loading") return;
    const cursor = before.nextRecentCursor;
    this.#recentAbort?.abort();
    const abort = new AbortController();
    this.#recentAbort = abort;
    const generation = ++this.#recentGeneration;
    const epoch = this.#epoch();
    this.#update((state) => ({
      ...state,
      recentStatus: "loading",
    }));
    try {
      const page = await this.#client.recent(cursor, 10, abort.signal);
      if (!this.#isCurrentRecent(generation, epoch)) return;
      this.#update((state) => ({
        ...state,
        recentlyRead: merge(state.recentlyRead, page.data),
        nextRecentCursor: page.nextCursor,
        recentStatus: "ready",
        recentFailure: null,
      }));
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentRecent(generation, epoch)) return;
      this.#update((state) => ({
        ...state,
        recentStatus: "error",
        recentFailure: brokerFailure(
          error,
          "broker_reports_recent_failed",
          "Broker report reading history could not be loaded.",
          "Retry loading reading history.",
        ),
      }));
      throw error;
    } finally {
      if (this.#recentAbort === abort) this.#recentAbort = null;
    }
  }

  async #loadHistory(background: boolean): Promise<void> {
    const { abort, generation, epoch } = this.#beginHistoryRequest();
    if (!background) {
      this.#update((state) => ({
        ...state,
        historyPage: {
          ...state.historyPage,
          status: "loading",
        },
      }));
    }
    try {
      const page = await this.#client.history(undefined, 50, abort.signal);
      if (!this.#isCurrentHistory(generation, epoch)) return;
      const historyWindow = firstPageWindow(page, generation);
      this.#update((state) => ({
        ...state,
        history: flattenWindow(historyWindow),
        historyWindow,
        historyScrollTop: 0,
        historyPage: {
          nextCursor: page.nextCursor,
          source: page.source,
          status: "ready",
          failure: null,
        },
      }));
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentHistory(generation, epoch)) return;
      if (!background) this.#commitFailure("historyPage", error);
      throw error;
    } finally {
      if (this.#historyAbort === abort) this.#historyAbort = null;
    }
  }

  async refresh(): Promise<void> {
    const owner = {};
    this.#refreshOwner = owner;
    const epoch = this.#epoch();
    this.#update((state) => ({
      ...state,
      refreshStatus: "running",
      refreshAcquired: null,
      historyScrollTop: 0,
    }));
    try {
      const result = await this.#client.refresh(
        this.#requestId("broker-reports-refresh"),
      );
      if (!this.#refreshIsCurrent(owner, epoch)) return;
      await this.#loadHistory(true);
      if (this.#refreshIsCurrent(owner, epoch)) {
        this.#update((state) => ({
          ...state,
          refreshStatus: "completed",
          refreshFailure: null,
          refreshAcquired: result.acquired,
          historyPage: {
            nextCursor: result.nextCursor,
            source: result.source,
            status: result.source === "localHistory" ? "offline" : "ready",
            failure: null,
          },
          historyWindow: updateWindowContinuation(
            state.historyWindow,
            result.nextCursor,
            result.source,
          ),
          historyScrollTop: 0,
        }));
      }
    } catch (error) {
      if (this.#refreshIsCurrent(owner, epoch)) {
        this.#update((state) => ({
          ...state,
          refreshStatus: "failed",
          refreshFailure: brokerFailure(
            error,
            "broker_reports_refresh_failed",
            "Broker reports could not be refreshed.",
            "Retry synchronizing broker reports.",
          ),
          refreshAcquired: null,
          historyPage: {
            ...state.historyPage,
            status: failureStatus(error),
          },
        }));
      }
      throw error;
    } finally {
      if (this.#refreshOwner === owner) this.#refreshOwner = null;
    }
  }

  async loadMore(): Promise<void> {
    const before = this.#state();
    const searching = Boolean(before.query);
    const target = searching ? "searchPage" : "historyPage";
    const cursor = before[target].nextCursor;
    if (!cursor) return;
    const { abort, generation, epoch } = searching
      ? this.#beginSearchRequest()
      : this.#beginHistoryRequest();
    this.#update((state) => ({
      ...state,
      [target]: {
        ...state[target],
        status: "loading",
      },
    }));
    try {
      const page = before.query
        ? await this.#client.search(
            before.query,
            cursor,
            50,
            abort.signal,
          )
        : before.historyPage.source === "localHistory"
          ? await this.#client.history(cursor, 50, abort.signal)
          : await this.#client.loadMore(
              cursor,
              this.#requestId("broker-reports-load-more"),
            );
      if (page.nextCursor !== null && page.nextCursor === cursor) {
        throw LocalApiError.contract();
      }
      if (searching) {
        if (!this.#isCurrentSearch(generation, epoch)) return;
        this.#commitSearchPage(page, true, before.query, generation, cursor);
      } else {
        if (!this.#isCurrentHistory(generation, epoch)) return;
        this.#commitHistoryPage(page, true, generation, cursor);
      }
    } catch (error) {
      const current = searching
        ? this.#isCurrentSearch(generation, epoch)
        : this.#isCurrentHistory(generation, epoch);
      if (abort.signal.aborted || !current) return;
      this.#commitFailure(target, error);
      throw error;
    } finally {
      if (searching && this.#searchAbort === abort) this.#searchAbort = null;
      if (!searching && this.#historyAbort === abort) this.#historyAbort = null;
    }
  }

  async search(query: string): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) {
      this.clearSearch();
      return;
    }
    const retainedResults = this.#state().query === trimmed
      ? this.#state().searchResults
      : [];
    const { abort, generation, epoch } = this.#beginSearchRequest();
    this.#update((state) => ({
      ...state,
      query: trimmed,
      searchResults: retainedResults,
      searchWindow: state.query === trimmed
        ? state.searchWindow
        : initialBrokerReportPageWindow(),
      searchScrollTop: 0,
      searchPage: {
        ...state.searchPage,
        nextCursor: null,
        source: null,
        status: "loading",
      },
    }));
    try {
      const page = await this.#client.search(
        trimmed,
        undefined,
        50,
        abort.signal,
      );
      if (!this.#isCurrentSearch(generation, epoch)) return;
      this.#commitSearchPage(page, false, trimmed, generation, null);
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentSearch(generation, epoch)) return;
      this.#commitFailure("searchPage", error);
      throw error;
    } finally {
      if (this.#searchAbort === abort) this.#searchAbort = null;
    }
  }

  clearSearch(): void {
    this.#searchGeneration += 1;
    this.#searchAbort?.abort();
    this.#searchAbort = null;
    this.#update((state) => ({
      ...state,
      query: "",
      searchResults: [],
      searchWindow: initialBrokerReportPageWindow(),
      searchScrollTop: 0,
      searchPage: initialBrokerReportPageState(),
    }));
  }

  openReport(reportId: string): void {
    const loadId = this.#requestId("broker-report-open");
    this.#update((state) => ({
      ...state,
      mode: "reader",
      activeReportId: reportId,
      activeReportSnapshot: findReport(state, reportId) ?? null,
      activeLoadId: loadId,
      openProgress: null,
    }));
  }

  async markRead(reportId: string): Promise<BrokerReportResource> {
    const owner = {};
    const epoch = this.#epoch();
    this.#readOwners.set(reportId, owner);
    try {
      const report = await this.#client.markRead(
        reportId,
        this.#requestId("broker-report-read"),
      );
      if (this.#reportReadIsCurrent(reportId, owner, epoch)) {
        this.#update((state) => ({
          ...state,
          history: upsert(state.history, report),
          historyWindow: updateWindowReport(state.historyWindow, report),
          searchResults: upsert(state.searchResults, report),
          searchWindow: updateWindowReport(state.searchWindow, report),
          recentlyRead: upsertRecent(state.recentlyRead, report),
          activeReportSnapshot: updateActiveSnapshot(state, report),
          readFailures: omitKey(state.readFailures, reportId),
        }));
      }
      return report;
    } catch (error) {
      if (this.#reportReadIsCurrent(reportId, owner, epoch)) {
        this.#update((state) => ({
          ...state,
          readFailures: {
            ...state.readFailures,
            [reportId]: brokerFailure(
              error,
              "broker_report_mark_read_failed",
              "The broker report could not be marked as read.",
              "Retry after the report opens successfully.",
            ),
          },
        }));
      }
      throw error;
    } finally {
      if (this.#readOwners.get(reportId) === owner) this.#readOwners.delete(reportId);
    }
  }

  closeReader(): void {
    this.#update((state) => ({
      ...state,
      mode: "list",
      activeReportId: null,
      activeReportSnapshot: null,
      activeLoadId: null,
      openProgress: null,
    }));
  }

  setScrollTop(scrollTop: number): void {
    if (!Number.isFinite(scrollTop) || scrollTop < 0) return;
    this.#update((state) => state.query
      ? { ...state, searchScrollTop: scrollTop }
      : { ...state, historyScrollTop: scrollTop });
  }

  contentSource(reportId: string, loadId: string): BrokerReportPdfSource {
    return this.#client.contentSource(reportId, loadId);
  }

  handleOpenProgress(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const { loadId, reportId, receivedBytes, totalBytes } =
      payload as Record<string, unknown>;
    if (
      typeof loadId !== "string"
      || typeof reportId !== "string"
      || !Number.isSafeInteger(receivedBytes)
      || !Number.isSafeInteger(totalBytes)
      || Number(receivedBytes) < 0
      || Number(totalBytes) <= 0
      || Number(receivedBytes) > Number(totalBytes)
    ) return;
    this.#update((state) => {
      if (state.activeLoadId !== loadId || state.activeReportId !== reportId) {
        return state;
      }
      const report = findReport(state, reportId);
      if (!report || report.sizeBytes !== totalBytes) return state;
      if (
        state.openProgress
        && state.openProgress.receivedBytes > Number(receivedBytes)
      ) return state;
      return {
        ...state,
        openProgress: {
          loadId,
          reportId,
          receivedBytes: Number(receivedBytes),
          totalBytes: Number(totalBytes),
        },
      };
    });
  }

  handleDownloadProgress(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const { reportId, receivedBytes, totalBytes } =
      payload as Record<string, unknown>;
    if (
      typeof reportId !== "string"
      || !Number.isSafeInteger(receivedBytes)
      || !Number.isSafeInteger(totalBytes)
      || Number(receivedBytes) < 0
      || Number(totalBytes) <= 0
      || Number(receivedBytes) > Number(totalBytes)
    ) return;
    this.#update((state) => {
      const activity = state.downloadByReport[reportId];
      const report = findReport(state, reportId);
      if (
        activity?.status !== "running"
        || !report
        || report.sizeBytes !== totalBytes
        || activity.receivedBytes > Number(receivedBytes)
      ) return state;
      return {
        ...state,
        downloadByReport: {
          ...state.downloadByReport,
          [reportId]: {
            status: "running",
            receivedBytes: Number(receivedBytes),
            totalBytes: Number(totalBytes),
          },
        },
      };
    });
  }

  download(reportId: string): Promise<BrokerReportResource> {
    const current = this.#downloads.get(reportId);
    if (current) return current;

    const report = findReport(this.#state(), reportId);
    if (report) {
      this.#update((state) => ({
        ...state,
        downloadByReport: {
          ...state.downloadByReport,
          [reportId]: {
            status: "running",
            receivedBytes: 0,
            totalBytes: report.sizeBytes,
            ...(state.downloadByReport[reportId]?.status === "failed"
              ? { failure: state.downloadByReport[reportId].failure }
              : {}),
          },
        },
      }));
    }

    const owner = {};
    const epoch = this.#epoch();
    this.#downloadOwners.set(reportId, owner);
    const request = this.#performDownload(reportId, owner, epoch);
    this.#downloads.set(reportId, request);
    const release = () => {
      if (
        this.#downloads.get(reportId) === request
        && this.#downloadOwners.get(reportId) === owner
      ) {
        this.#downloads.delete(reportId);
        this.#downloadOwners.delete(reportId);
      }
    };
    void request.then(release, release);
    return request;
  }

  async #performDownload(
    reportId: string,
    owner: object,
    epoch: ControllerEpoch,
  ): Promise<BrokerReportResource> {
    try {
      const report = await this.#client.download(
        reportId,
        this.#requestId("broker-report-download"),
      );
      if (this.#downloadIsCurrent(reportId, owner, epoch)) this.#update((state) => {
        const downloadByReport = { ...state.downloadByReport };
        delete downloadByReport[reportId];
        return {
          ...state,
          downloadByReport,
          history: upsert(state.history, report),
          historyWindow: updateWindowReport(state.historyWindow, report),
          searchResults: upsert(state.searchResults, report),
          searchWindow: updateWindowReport(state.searchWindow, report),
          recentlyRead: upsert(state.recentlyRead, report),
          activeReportSnapshot: updateActiveSnapshot(state, report),
        };
      });
      return report;
    } catch (error) {
      if (this.#downloadIsCurrent(reportId, owner, epoch)) this.#update((state) => ({
        ...state,
        downloadByReport: {
          ...state.downloadByReport,
          [reportId]: {
            status: "failed",
            failure: brokerFailure(
              error,
              "broker_report_download_failed",
              "The broker report could not be downloaded.",
              "Retry downloading this broker report.",
            ),
          },
        },
      }));
      throw error;
    }
  }

  #beginHistoryRequest(): {
    abort: AbortController;
    generation: number;
    epoch: ControllerEpoch;
  } {
    this.#historyAbort?.abort();
    const abort = new AbortController();
    this.#historyAbort = abort;
    return { abort, generation: ++this.#historyGeneration, epoch: this.#epoch() };
  }

  #beginSearchRequest(): {
    abort: AbortController;
    generation: number;
    epoch: ControllerEpoch;
  } {
    this.#searchAbort?.abort();
    const abort = new AbortController();
    this.#searchAbort = abort;
    return { abort, generation: ++this.#searchGeneration, epoch: this.#epoch() };
  }

  #isCurrentHistory(generation: number, epoch: ControllerEpoch): boolean {
    return generation === this.#historyGeneration && this.#epochIsCurrent(epoch);
  }

  #isCurrentSearch(generation: number, epoch: ControllerEpoch): boolean {
    return generation === this.#searchGeneration && this.#epochIsCurrent(epoch);
  }

  #isCurrentRecent(generation: number, epoch: ControllerEpoch): boolean {
    return generation === this.#recentGeneration && this.#epochIsCurrent(epoch);
  }

  #refreshIsCurrent(owner: object, epoch: ControllerEpoch): boolean {
    return this.#refreshOwner === owner && this.#epochIsCurrent(epoch);
  }

  #downloadIsCurrent(reportId: string, owner: object, epoch: ControllerEpoch): boolean {
    return this.#downloadOwners.get(reportId) === owner && this.#epochIsCurrent(epoch);
  }

  #reportReadIsCurrent(reportId: string, owner: object, epoch: ControllerEpoch): boolean {
    return this.#readOwners.get(reportId) === owner && this.#epochIsCurrent(epoch);
  }

  #epoch(): ControllerEpoch {
    const state = this.#store.getState();
    return {
      lifecycle: this.#lifecycleEpoch,
      account: accountIdentity(state.account),
      serviceInstanceId: state.serviceInstanceId,
    };
  }

  #epochIsCurrent(epoch: ControllerEpoch): boolean {
    const state = this.#store.getState();
    return epoch.lifecycle === this.#lifecycleEpoch
      && epoch.account === accountIdentity(state.account)
      && epoch.serviceInstanceId === state.serviceInstanceId;
  }

  #commitHistoryPage(
    page: BrokerReportPageResource,
    append: boolean,
    generation: number,
    cursor: string | null,
  ): void {
    this.#update((state) => {
      const historyWindow = appendPage(
        state.historyWindow,
        page,
        generation,
        cursor,
        append,
      );
      return {
        ...state,
        history: flattenWindow(historyWindow),
        historyWindow,
        historyPage: {
          nextCursor: page.nextCursor,
          source: page.source,
          status: "ready",
          failure: null,
        },
      };
    });
  }

  #commitSearchPage(
    page: BrokerReportPageResource,
    append: boolean,
    query: string,
    generation: number,
    cursor: string | null,
  ): void {
    this.#update((state) => {
      const searchWindow = appendPage(
        state.searchWindow,
        page,
        generation,
        cursor,
        append,
      );
      return {
        ...state,
        query,
        searchResults: flattenWindow(searchWindow),
        searchWindow,
        searchPage: {
          nextCursor: page.nextCursor,
          source: page.source,
          status: page.source === "localHistory" ? "offline" : "ready",
          failure: null,
        },
      };
    });
  }

  #commitFailure(target: "historyPage" | "searchPage", error: unknown): void {
    this.#update((state) => ({
      ...state,
      [target]: {
        ...state[target],
        status: failureStatus(error),
        failure: brokerFailure(
          error,
          target === "historyPage" ? "broker_reports_history_failed" : "broker_reports_search_failed",
          target === "historyPage"
            ? "Broker report history could not be loaded."
            : "Broker report search could not be completed.",
          target === "historyPage"
            ? "Retry loading broker report history."
            : "Retry this broker report search.",
        ),
      },
    }));
  }

  #state(): BrokerReportsState {
    return this.#store.getState().researchRepository.brokerReports;
  }

  #update(update: (state: BrokerReportsState) => BrokerReportsState): void {
    this.#store.setState((state) => ({
      researchRepository: {
        ...state.researchRepository,
        brokerReports: update(state.researchRepository.brokerReports),
      },
    }));
  }
}

function merge(
  current: BrokerReportResource[],
  incoming: BrokerReportResource[],
): BrokerReportResource[] {
  const seen = new Set<string>();
  const merged: BrokerReportResource[] = [];
  for (const report of [...current, ...incoming]) {
    if (seen.has(report.id)) continue;
    seen.add(report.id);
    merged.push(report);
  }
  return merged;
}

function deduplicate(reports: BrokerReportResource[]): BrokerReportResource[] {
  return merge([], reports);
}

function firstPageWindow(
  page: BrokerReportPageResource,
  generation: number,
): BrokerReportPageWindow {
  return appendPage(initialBrokerReportPageWindow(), page, generation, null, false);
}

function appendPage(
  window: BrokerReportPageWindow,
  page: BrokerReportPageResource,
  generation: number,
  cursor: string | null,
  append: boolean,
): BrokerReportPageWindow {
  const loaded: BrokerReportLoadedPage = {
    cursor,
    generation,
    items: page.data.slice(0, BROKER_REPORT_PAGE_SIZE),
    nextCursor: page.nextCursor,
    source: page.source,
  };
  if (!append) {
    return {
      discardedLeadingPages: false,
      generation,
      pages: [loaded],
    };
  }
  const pages = [...window.pages, loaded];
  const overflow = pages.length > BROKER_REPORT_PAGE_LIMIT;
  return {
    discardedLeadingPages: window.discardedLeadingPages || overflow,
    generation,
    pages: overflow ? pages.slice(pages.length - BROKER_REPORT_PAGE_LIMIT) : pages,
  };
}

function flattenWindow(window: BrokerReportPageWindow): BrokerReportResource[] {
  return deduplicate(window.pages.flatMap((page) => page.items));
}

function updateWindowContinuation(
  window: BrokerReportPageWindow,
  nextCursor: string | null,
  source: "cloud" | "localHistory",
): BrokerReportPageWindow {
  if (window.pages.length === 0) return window;
  const pages = [...window.pages];
  pages[pages.length - 1] = { ...pages[pages.length - 1], nextCursor, source };
  return { ...window, pages };
}

function updateWindowReport(
  window: BrokerReportPageWindow,
  report: BrokerReportResource,
): BrokerReportPageWindow {
  return {
    ...window,
    pages: window.pages.map((page) => ({
      ...page,
      items: page.items.map((candidate) => candidate.id === report.id ? report : candidate),
    })),
  };
}

function upsert(
  reports: BrokerReportResource[],
  incoming: BrokerReportResource,
): BrokerReportResource[] {
  return reports.some((report) => report.id === incoming.id)
    ? reports.map((report) => report.id === incoming.id ? incoming : report)
    : reports;
}

function upsertRecent(
  reports: BrokerReportResource[],
  incoming: BrokerReportResource,
): BrokerReportResource[] {
  return [incoming, ...reports.filter((report) => report.id !== incoming.id)];
}

function findReport(
  state: BrokerReportsState,
  reportId: string,
): BrokerReportResource | undefined {
  if (state.activeReportSnapshot?.id === reportId) return state.activeReportSnapshot;
  return [...state.history, ...state.searchResults, ...state.recentlyRead]
    .find((report) => report.id === reportId);
}

function updateActiveSnapshot(
  state: BrokerReportsState,
  report: BrokerReportResource,
): BrokerReportResource | null {
  return state.activeReportSnapshot?.id === report.id ? report : state.activeReportSnapshot;
}

function failureStatus(error: unknown): BrokerReportPageState["status"] {
  return error instanceof LocalApiError && [
    "network_unavailable",
    "broker_reports_cloud_unavailable",
    "broker_reports_unavailable",
  ].includes(error.code)
    ? "offline"
    : "error";
}

function accountIdentity(account: AccountSnapshot): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function settlePage(page: BrokerReportPageState): BrokerReportPageState {
  return page.status === "loading" ? { ...page, status: "idle" } : page;
}

function brokerFailure(
  error: unknown,
  code: string,
  message: string,
  action: string,
): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
  return failure.code === "broker_reports_unavailable"
    ? {
        ...failure,
        message: "券商研报库暂时不可用。",
        action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
      }
    : failure;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
