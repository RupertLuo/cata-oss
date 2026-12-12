import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WechatHubErrorResource, WechatSubscriptionOperationResource } from "../../../local-backend/selected-channel/wechat";
import { WechatArticleLinkSubscription } from "./WechatArticleLinkSubscription";

afterEach(cleanup);

const queued: WechatSubscriptionOperationResource = {
  operationId: "wsi_abcdefghijklmnop",
  state: "queued",
  source: null,
  quota: { used: 1, limit: 20 },
  message: "已加入队列",
  retryAfterSeconds: 3,
  error: null,
  createdAtMs: 1,
  updatedAtMs: 1,
};

describe("WechatArticleLinkSubscription", () => {
  it("removes a queued notice when its success notification arrives before the operation refresh", () => {
    const props = {
      busy: false,
      onSubmit: vi.fn(),
      operations: [queued, { ...queued, operationId: "wsi_otheroperation" }],
      quota: queued.quota,
    };
    const { rerender } = render(<WechatArticleLinkSubscription {...props} />);
    expect(screen.getAllByText(/已加入队列/)).toHaveLength(2);

    rerender(<WechatArticleLinkSubscription {...props} notifications={[{
      notificationId: "wxn_abcdefghijklmnop",
      operationId: queued.operationId,
      eventType: "subscription_succeeded",
      title: "关注成功",
      message: "测试公众号已加入订阅",
      source: { sourceId: "wxs_abcdefghijklmnop", displayName: "测试公众号", state: "active" },
      error: null,
      createdAtMs: 2,
      seenAtMs: 3,
    }]} />);
    expect(screen.getAllByText(/已加入队列/)).toHaveLength(1);

    rerender(<WechatArticleLinkSubscription {...props} operations={[
      { ...queued, state: "active", retryAfterSeconds: null },
      { ...queued, operationId: "wsi_otheroperation", state: "cancelled", retryAfterSeconds: null },
    ]} />);
    expect(screen.queryByLabelText("公众号订阅处理状态")).not.toBeInTheDocument();
  });

  // Renderer projection regression; hand-built hub errors, no remote subscription or polling.
  it.each([
    ["wechat_subscription_quota_exceeded", "已达到个人自订阅公众号数量上限"],
    ["idempotency_conflict", "这次订阅请求与已有请求不一致"],
    ["invalid_wechat_article_link", "无法识别这篇公众号文章"],
    ["queue_paused", "公众号订阅服务暂时暂停"],
    ["device_unavailable", "公众号订阅服务暂时不可用"],
    ["source_identity_conflict", "暂时无法确认公众号身份"],
    ["rate_limited", "公众号订阅请求过于频繁"],
  ] as const)("projects %s without showing upstream text", (code, message) => {
    const error: WechatHubErrorResource = {
      code,
      message: "upstream failed token=private-secret",
      retryable: false,
    };
    render(<WechatArticleLinkSubscription
      busy={false}
      onSubmit={vi.fn()}
      operations={[{ ...queued, state: "failed", error, retryAfterSeconds: null }]}
      quota={{ used: 1, limit: 20 }}
    />);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("alert")).not.toHaveTextContent("upstream failed");
    expect(screen.queryByText("正在识别公众号")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看技术信息" }));
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(code);
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("token=[REDACTED]");
    expect(screen.getByLabelText("原始错误信息")).not.toHaveTextContent("private-secret");
  });

  it("validates the link and explains the delayed queued state", async () => {
    const submit = vi.fn(async () => undefined);
    const { rerender } = render(
      <WechatArticleLinkSubscription
        busy={false}
        onSubmit={submit}
        operations={[]}
        quota={{ used: 0, limit: 20 }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "公众号文章链接" });
    fireEvent.change(input, { target: { value: "https://example.com/not-wechat" } });
    fireEvent.click(screen.getByRole("button", { name: "订阅" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("mp.weixin.qq.com/s/");
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(input, {
      target: { value: "  https://mp.weixin.qq.com/s/article-1  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "订阅" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(
      "https://mp.weixin.qq.com/s/article-1",
    ));

    rerender(
      <WechatArticleLinkSubscription
        busy={false}
        onSubmit={submit}
        operations={[queued]}
        quota={{ used: 1, limit: 20 }}
      />,
    );
    expect(screen.getByLabelText("自订阅公众号额度")).toHaveTextContent("1 / 20");
    expect(screen.getByText(/已加入队列，通常需要 1–2 分钟/)).toBeVisible();
    expect(screen.getByText(/完成后会通知你/)).toBeVisible();
  });

  it("disables new submissions when the personal quota is full", () => {
    render(
      <WechatArticleLinkSubscription
        busy={false}
        onSubmit={vi.fn()}
        operations={[]}
        quota={{ used: 20, limit: 20 }}
      />,
    );
    expect(screen.getByRole("textbox", { name: "公众号文章链接" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "订阅" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("已达到个人自订阅公众号数量上限");
  });
});
