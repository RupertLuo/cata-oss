import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { WechatRefreshStatus } from "./WechatRefreshStatus";

afterEach(cleanup);

describe("WechatRefreshStatus", () => {
  it("shows compact progress and expands automatic synchronization details", async () => {
    render(<WechatRefreshStatus catchingUp={false} lastUpdate={null} status={{
      status: "running", phase: "feeds", completed: 3, total: 10,
      summary: null, errorCode: null,
    }} />);
    const trigger = screen.getByRole("button", { name: "同步状态：正在同步 3/10" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "公众号同步状态" })).toBeVisible();
    });
    expect(screen.getByRole("progressbar", { name: "公众号同步进度" }))
      .toHaveAttribute("aria-valuenow", "3");
    expect(screen.getByText("已处理 3 / 10 个公众号")).toBeVisible();
    expect(screen.getByText("系统会自动同步，无需手动操作。")).toBeVisible();
  });

  it("shows completed summaries and the latest successful update", async () => {
    render(<WechatRefreshStatus catchingUp={false} lastUpdate={1_783_861_260_000} status={{
      status: "completed", phase: "metadata", completed: 4, total: 4,
      errorCode: null,
      summary: {
        accountTotal: 3, accountSucceeded: 2, accountFailed: 1,
        articleDiscovered: 7, results: [],
      },
    }} />);
    const trigger = screen.getByRole("button", { name: /同步状态：已同步/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByText("成功 2 / 3 个公众号")).toBeVisible());
    expect(screen.getByText("发现 7 篇文章")).toBeVisible();
    expect(screen.getByText("最近成功同步")).toBeVisible();
  });

  it("does not present an empty catalog poll as a zero-of-zero feed sync", async () => {
    render(<WechatRefreshStatus catchingUp={false} lastUpdate={1_783_861_260_000} status={{
      status: "completed", phase: null, completed: 0, total: 0,
      errorCode: null,
      summary: {
        accountTotal: 0, accountSucceeded: 0, accountFailed: 0,
        articleDiscovered: 0, results: [],
      },
    }} />);

    fireEvent.click(screen.getByRole("button", { name: /同步状态：已同步/ }));
    await waitFor(() => expect(screen.getByText("最近成功同步")).toBeVisible());
    expect(screen.queryByText("成功 0 / 0 个公众号")).not.toBeInTheDocument();
    expect(screen.queryByText("发现 0 篇文章")).not.toBeInTheDocument();
  });

  it("retains stable failure feedback", async () => {
    render(<WechatRefreshStatus catchingUp={false} lastUpdate={null} status={{
      status: "failed", phase: "metadata", completed: 2, total: 4,
      errorCode: "article_request_failed", summary: null,
    }} />);
    const trigger = screen.getByRole("button", { name: "同步状态：同步失败" });
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByText("自动同步暂时失败，系统会稍后重试。")).toBeVisible();
    });
  });

  it("restores one retained account failure after restart while refresh is idle", async () => {
    render(<WechatRefreshStatus
      accounts={[{
        accountId: "account-1", fakeid: "fakeid-1", nickname: "测试公众号", alias: "",
        avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
        categoryId: "uncategorized", categoryAssignment: "user", subscribed: true,
        serverPresent: true, syncState: "retrying",
        lastUpdateAttemptAtMs: 42, lastUpdateSuccessAtMs: null,
        lastUpdateError: "feed_host_unavailable",
        lastUpdateFailure: {
          status: null, code: "feed_host_unavailable", message: "来源暂时不可用。",
          action: "稍后重试。", retryable: null, diagnostic: null, occurredAtMs: 42,
        },
      }]}
      catchingUp={false}
      lastUpdate={null}
      status={{
        status: "idle", phase: "feeds", completed: 0, total: 0,
        summary: null, errorCode: null,
      }}
    />);
    fireEvent.click(screen.getByRole("button", { name: "同步状态：尚未同步" }));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(1));
    expect(screen.getByText("测试公众号 同步失败")).toBeVisible();
  });

  it("distinguishes catch-up, partial, and offline states", async () => {
    const running = {
      status: "running" as const, phase: "feeds" as const, completed: 1, total: 2,
      summary: null, errorCode: null,
    };
    const { rerender } = render(
      <WechatRefreshStatus catchingUp lastUpdate={null} status={running} />,
    );
    expect(screen.getByRole("button", { name: "同步状态：正在补齐 1/2" })).toBeVisible();

    const summary = {
      accountTotal: 1, accountSucceeded: 0, accountFailed: 1,
      articleDiscovered: 0, results: [{
        accountId: "account-1", succeeded: false, articleDiscovered: 0,
        errorCode: "feed_host_unavailable",
        failure: {
          status: null, code: "feed_host_unavailable", message: "来源暂时不可用。",
          action: "稍后重试。", retryable: null, diagnostic: null, occurredAtMs: 42,
        },
      }],
    };
    rerender(<WechatRefreshStatus catchingUp={false} lastUpdate={null} status={{
      status: "partial", phase: "feeds", completed: 1, total: 1, summary, errorCode: null,
    }} />);
    expect(screen.getByRole("button", { name: "同步状态：部分内容待重试" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "同步状态：部分内容待重试" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "feed_host_unavailable",
    ));
    rerender(<WechatRefreshStatus catchingUp={false} lastUpdate={null} status={{
      status: "offline", phase: "feeds", completed: 1, total: 1, summary, errorCode: null,
    }} />);
    expect(screen.getByRole("button", { name: "同步状态：当前离线" })).toBeVisible();
  });
});
