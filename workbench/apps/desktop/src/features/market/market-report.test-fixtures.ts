import type { BrokerReportResource } from "../../local-backend/research-repository/broker-reports/contracts";
import type { BrokerReportsBinding } from "../research-repository/broker-reports/binding";
import { initialBrokerReportsState } from "../../state/research-repository/broker-reports/state";

export function sampleReport(
  overrides: Partial<BrokerReportResource> = {},
): BrokerReportResource {
  return {
    id: `rh_${"a".repeat(64)}`,
    title: "腾讯控股：业务投入与回报观察（模拟研报）",
    reportDate: "2026-09-11",
    institution: "示例证券",
    author: "模拟研究员",
    reportType: "公司研究",
    tsCode: "00700.HK",
    securityName: "腾讯控股",
    industryName: "互联网",
    sizeBytes: 1024,
    contentVersion: `cv_${"b".repeat(64)}`,
    readAtMs: null,
    lastReadAtMs: null,
    downloadState: "notDownloaded",
    ...overrides,
  };
}

export function sampleReportsBinding(): BrokerReportsBinding {
  const noop = async () => {};
  return {
    state: initialBrokerReportsState(),
    recentlyRead: [],
    actions: {
      findReports: async () => ({
        data: [sampleReport()],
        nextCursor: null,
        source: "cloud",
      }),
      load: noop,
      reloadLatest: noop,
      loadRecent: noop,
      loadMoreRecent: noop,
      refresh: noop,
      loadMore: noop,
      search: noop,
      clearSearch: noop,
      openReport: noop,
      closeReader: noop,
      setScrollTop: noop,
      download: async () => sampleReport({ downloadState: "current" }),
      markRead: async () => sampleReport({ readAtMs: 1, lastReadAtMs: 1 }),
      contentSource: (id, loadId) => ({
        id: `${id}#${loadId}`,
        url: "https://fixture.invalid/report.pdf",
        httpHeaders: {},
      }),
    },
  };
}
