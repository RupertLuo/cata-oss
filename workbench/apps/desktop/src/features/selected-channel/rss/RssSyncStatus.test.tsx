import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { RssSyncStatusResource } from "../../../local-backend/selected-channel/rss/contracts";
import { RssSyncStatus } from "./RssSyncStatus";

afterEach(cleanup);

const idle: RssSyncStatusResource = {
  status: "idle",
  completed: 0,
  total: 0,
  succeeded: 0,
  failed: 0,
  articleDiscovered: 0,
  lastSuccessAtMs: null,
  errorCode: null,
};

describe("RssSyncStatus", () => {
  it.each([
    [{ ...idle, status: "running", completed: 1, total: 2, succeeded: 1 }, "正在同步行业信息"],
    [{ ...idle, status: "partial", completed: 2, total: 2, succeeded: 1, failed: 1 }, "部分来源待重试"],
    [{ ...idle, status: "offline" }, "当前离线，继续显示已保存文章"],
  ] as const)("shows actionable synchronization states", (syncStatus, copy) => {
    render(<RssSyncStatus articleCount={3} loading={false} onRetry={() => {}} syncStatus={syncStatus} />);
    expect(screen.getByRole("status")).toHaveTextContent(copy);
  });

  it("shows the final empty state", () => {
    render(
      <RssSyncStatus articleCount={0} loading={false} onRetry={() => {}} syncStatus={idle} />,
    );
    expect(screen.getByText("暂时没有行业信息")).toBeVisible();
  });

  it("shows one retained source failure beside a partial status", () => {
    render(
      <RssSyncStatus
        articleCount={3}
        loading={false}
        onRetry={() => {}}
        sources={[{
          sourceId: "source-1", name: "测试来源", category: "行业", sourceGroup: "CHINA",
          sortOrder: 0, active: true, lastSuccessAtMs: null,
          lastErrorCode: "feed-host-unavailable",
          lastFailure: {
            status: null, code: "feed-host-unavailable", message: "来源暂时不可用。",
            action: "稍后重试。", retryable: null, diagnostic: null, occurredAtMs: 42,
          },
        }]}
        syncStatus={{ ...idle, status: "partial", completed: 1, total: 1, failed: 1 }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "rss_source_sync_failed",
    );
    expect(screen.getByText("测试来源 同步失败")).toBeVisible();
  });

  it("restores one retained source failure after restart while sync is idle", () => {
    render(
      <RssSyncStatus
        articleCount={3}
        loading={false}
        onRetry={() => {}}
        sources={[{
          sourceId: "source-1", name: "重启来源", category: "行业", sourceGroup: "CHINA",
          sortOrder: 0, active: true, lastSuccessAtMs: null,
          lastErrorCode: "feed-host-unavailable",
          lastFailure: {
            status: null, code: "feed-host-unavailable", message: "来源暂时不可用。",
            action: "稍后重试。", retryable: null, diagnostic: null, occurredAtMs: 42,
          },
        }]}
        syncStatus={idle}
      />,
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByText("重启来源 同步失败")).toBeVisible();
  });

  it("does not repeat a completed-success banner above existing rows", () => {
    render(
      <RssSyncStatus
        articleCount={3}
        loading={false}
        onRetry={() => {}}
        syncStatus={{ ...idle, status: "completed" }}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("distinguishes first loading from a final empty feed", () => {
    render(<RssSyncStatus articleCount={0} loading onRetry={() => {}} syncStatus={idle} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在加载行业信息");
    expect(screen.queryByText("暂时没有行业信息")).toBeNull();
  });
});
