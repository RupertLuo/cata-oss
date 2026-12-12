import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";

export type BrokerReportDownloadActivity =
  | {
      status: "running";
      receivedBytes: number;
      totalBytes: number;
      failure?: AppFailure;
    }
  | {
      status: "failed";
      failure: AppFailure;
    };

export interface BrokerReportOpenProgress {
  loadId: string;
  reportId: string;
  receivedBytes: number;
  totalBytes: number;
}

export type BrokerReportPageStatus = "idle" | "loading" | "ready" | "offline" | "error";

export interface BrokerReportPageState {
  nextCursor: string | null;
  source: "cloud" | "localHistory" | null;
  status: BrokerReportPageStatus;
  failure: AppFailure | null;
}

export const BROKER_REPORT_PAGE_LIMIT = 5;
export const BROKER_REPORT_PAGE_SIZE = 50;

export interface BrokerReportLoadedPage {
  cursor: string | null;
  generation: number;
  items: BrokerReportResource[];
  nextCursor: string | null;
  source: "cloud" | "localHistory";
}

export interface BrokerReportPageWindow {
  discardedLeadingPages: boolean;
  generation: number;
  pages: BrokerReportLoadedPage[];
}

export interface BrokerReportsState {
  loadVersion: number;
  mode: "list" | "reader";
  query: string;
  history: BrokerReportResource[];
  recentlyRead: BrokerReportResource[];
  searchResults: BrokerReportResource[];
  historyWindow: BrokerReportPageWindow;
  searchWindow: BrokerReportPageWindow;
  historyPage: BrokerReportPageState;
  nextRecentCursor: string | null;
  searchPage: BrokerReportPageState;
  activeReportId: string | null;
  activeReportSnapshot: BrokerReportResource | null;
  activeLoadId: string | null;
  historyScrollTop: number;
  searchScrollTop: number;
  recentStatus: "idle" | "loading" | "ready" | "error";
  recentFailure: AppFailure | null;
  refreshStatus: "idle" | "running" | "completed" | "failed";
  refreshFailure: AppFailure | null;
  refreshAcquired: number | null;
  downloadByReport: Record<string, BrokerReportDownloadActivity>;
  readFailures: Record<string, AppFailure>;
  openProgress: BrokerReportOpenProgress | null;
}

export function initialBrokerReportPageState(): BrokerReportPageState {
  return {
    nextCursor: null,
    source: null,
    status: "idle",
    failure: null,
  };
}

export function initialBrokerReportPageWindow(): BrokerReportPageWindow {
  return {
    discardedLeadingPages: false,
    generation: 0,
    pages: [],
  };
}

export function initialBrokerReportsState(): BrokerReportsState {
  return {
    loadVersion: 0,
    mode: "list",
    query: "",
    history: [],
    recentlyRead: [],
    searchResults: [],
    historyWindow: initialBrokerReportPageWindow(),
    searchWindow: initialBrokerReportPageWindow(),
    historyPage: initialBrokerReportPageState(),
    nextRecentCursor: null,
    searchPage: initialBrokerReportPageState(),
    activeReportId: null,
    activeReportSnapshot: null,
    activeLoadId: null,
    historyScrollTop: 0,
    searchScrollTop: 0,
    recentStatus: "idle",
    recentFailure: null,
    refreshStatus: "idle",
    refreshFailure: null,
    refreshAcquired: null,
    downloadByReport: {},
    readFailures: {},
    openProgress: null,
  };
}

export function visibleBrokerReports(state: BrokerReportsState): BrokerReportResource[] {
  return state.query ? state.searchResults : state.history;
}

export function visibleBrokerReportsPage(state: BrokerReportsState): BrokerReportPageState {
  return state.query ? state.searchPage : state.historyPage;
}

export function visibleBrokerReportsScrollTop(state: BrokerReportsState): number {
  return state.query ? state.searchScrollTop : state.historyScrollTop;
}

export function visibleBrokerReportsWindow(state: BrokerReportsState): BrokerReportPageWindow {
  return state.query ? state.searchWindow : state.historyWindow;
}
