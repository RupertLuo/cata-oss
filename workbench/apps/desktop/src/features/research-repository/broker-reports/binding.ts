import { useMemo } from "react";

import type { BrokerReportPdfSource, BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import type { BrokerReportsController } from "../../../state/research-repository/broker-reports/controller";
import type { BrokerReportsState } from "../../../state/research-repository/broker-reports/state";

export interface BrokerReportsActions {
  findReports?: BrokerReportsController["findReports"];
  load(): Promise<unknown> | unknown;
  reloadLatest(): Promise<unknown> | unknown;
  loadRecent(): Promise<unknown> | unknown;
  loadMoreRecent(): Promise<unknown> | unknown;
  refresh(): Promise<unknown> | unknown;
  loadMore(): Promise<unknown> | unknown;
  search(query: string): Promise<unknown> | unknown;
  clearSearch(): void;
  openReport(reportId: string): void;
  closeReader(): void;
  setScrollTop(scrollTop: number): void;
  download(reportId: string): Promise<BrokerReportResource>;
  markRead(reportId: string): Promise<BrokerReportResource>;
  contentSource(reportId: string, loadId: string): BrokerReportPdfSource;
}

export type BrokerReportsPageActions = Omit<BrokerReportsActions, "load">;

export interface BrokerReportsBinding {
  state: BrokerReportsState;
  recentlyRead: readonly BrokerReportResource[];
  actions: BrokerReportsActions;
}

export function useBrokerReportsBinding(
  state: BrokerReportsState,
  controller: BrokerReportsController,
): BrokerReportsBinding {
  const actions = useMemo<BrokerReportsActions>(() => ({
    findReports: (query, signal) => controller.findReports(query, signal),
    clearSearch: () => controller.clearSearch(),
    closeReader: () => controller.closeReader(),
    contentSource: (reportId, loadId) => controller.contentSource(reportId, loadId),
    download: (reportId) => controller.download(reportId),
    load: () => controller.load(),
    reloadLatest: () => controller.reloadLatest(),
    loadRecent: () => controller.loadRecent(),
    loadMoreRecent: () => controller.loadMoreRecent(),
    loadMore: () => controller.loadMore(),
    markRead: (reportId) => controller.markRead(reportId),
    openReport: (reportId) => controller.openReport(reportId),
    refresh: () => controller.refresh(),
    search: (query) => controller.search(query),
    setScrollTop: (scrollTop) => controller.setScrollTop(scrollTop),
  }), [controller]);
  return useMemo(
    () => ({ actions, recentlyRead: state.recentlyRead, state }),
    [actions, state],
  );
}
