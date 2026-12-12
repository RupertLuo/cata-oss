// Boundary: Renderer tests for the broker-report reading-history popover.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrokerReportResource } from "../../../local-backend/research-repository/broker-reports/contracts";
import { BrokerReportsHistoryMenu } from "./BrokerReportsHistoryMenu";

afterEach(cleanup);

describe("BrokerReportsHistoryMenu", () => {
  it("loads on first open, opens a report, paginates, and restores focus after Escape", async () => {
    const onLoad = vi.fn();
    const onLoadMore = vi.fn();
    const onOpen = vi.fn();
    render(
      <BrokerReportsHistoryMenu
        hasMore
        onLoad={onLoad}
        onLoadMore={onLoadMore}
        onOpen={onOpen}
        reports={[report("a", "最近阅读", 200), report("b", "较早阅读", 100)]}
        status="ready"
      />,
    );

    const trigger = screen.getByRole("button", { name: "阅读历史" });
    fireEvent.click(trigger);
    expect(onLoad).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "阅读历史" })).toBeVisible();
    });
    const reports = screen.getAllByRole("button", { name: /打开历史研报/ });
    expect(reports[0]).toHaveTextContent("最近阅读");
    fireEvent.click(screen.getByRole("button", { name: "加载更多阅读历史" }));
    expect(onLoadMore).toHaveBeenCalledOnce();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "阅读历史" })).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());

    fireEvent.click(trigger);
    expect(onLoad).toHaveBeenCalledOnce();
    fireEvent.click(screen.getAllByRole("button", { name: /打开历史研报/ })[0]);
    expect(screen.queryByRole("region", { name: "阅读历史" })).not.toBeInTheDocument();
    expect(onOpen).toHaveBeenCalledWith(`rh_${"a".repeat(64)}`);
  });

  it("shows empty, retry, and completed states and closes on an outside click", async () => {
    const onLoad = vi.fn();
    const onLoadMore = vi.fn();
    const { rerender } = render(
      <BrokerReportsHistoryMenu
        hasMore={false}
        onLoad={onLoad}
        onLoadMore={onLoadMore}
        onOpen={vi.fn()}
        reports={[]}
        status="ready"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "阅读历史" }));
    await waitFor(() => expect(screen.getByText("暂无阅读历史")).toBeVisible());

    rerender(
      <BrokerReportsHistoryMenu
        hasMore
        onLoad={onLoad}
        onLoadMore={onLoadMore}
        onOpen={vi.fn()}
        reports={[report("a", "最近阅读", 200)]}
        status="error"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试加载更多阅读历史" }));
    expect(onLoadMore).toHaveBeenCalledOnce();

    rerender(
      <BrokerReportsHistoryMenu
        hasMore={false}
        onLoad={onLoad}
        onLoadMore={onLoadMore}
        onOpen={vi.fn()}
        reports={[report("a", "最近阅读", 200)]}
        status="ready"
      />,
    );
    expect(screen.getByText("已加载全部")).toBeVisible();
    fireEvent.click(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "阅读历史" })).not.toBeInTheDocument();
    });
  });
});

function report(suffix: string, title: string, lastReadAtMs: number): BrokerReportResource {
  return {
    id: `rh_${suffix.repeat(64)}`,
    title,
    reportDate: "20260726",
    institution: "示例证券",
    author: "研究员",
    reportType: "行业研究",
    tsCode: null,
    securityName: null,
    industryName: "半导体",
    sizeBytes: 1024,
    contentVersion: `cv_${suffix.repeat(64)}`,
    readAtMs: 100,
    lastReadAtMs,
    downloadState: "notDownloaded",
  };
}
