import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WechatSubscriptionNotificationResource } from "../../../local-backend/selected-channel/wechat";
import { WechatSubscriptionNotifications } from "./WechatSubscriptionNotifications";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const notification: WechatSubscriptionNotificationResource = {
  notificationId: "wxn_abcdefghijklmnop",
  operationId: "wsi_abcdefghijklmnop",
  eventType: "subscription_succeeded",
  title: "关注成功",
  message: "测试公众号已加入订阅",
  source: {
    sourceId: "wxs_abcdefghijklmnop",
    displayName: "测试公众号",
    state: "active",
  },
  error: null,
  createdAtMs: 1,
  seenAtMs: null,
};

describe("WechatSubscriptionNotifications", () => {
  // Timer regression with local notifications and fake time; no Backend or OS notifications.
  it("dismisses success after five seconds despite refreshed props and preserves the inbox", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    const markSeen = vi.fn();
    const props = { notifications: [notification], onMarkSeen: markSeen, toast: notification };
    const { rerender } = render(<WechatSubscriptionNotifications {...props} onDismissToast={dismiss} />);
    act(() => vi.advanceTimersByTime(4_000));
    expect(dismiss).not.toHaveBeenCalled();
    const latestDismiss = vi.fn();
    rerender(<WechatSubscriptionNotifications {...props} toast={{ ...notification }} onDismissToast={latestDismiss} />);
    act(() => vi.advanceTimersByTime(1_000));
    expect(latestDismiss).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    expect(markSeen).not.toHaveBeenCalled();
    rerender(<WechatSubscriptionNotifications {...props} toast={null} onDismissToast={latestDismiss} />);
    expect(screen.queryByRole("status", { name: "公众号订阅通知" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "订阅通知" })).toBeVisible();
  });

  it("gives each success its own timeout and cancels it for failures or unmount", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    const props = { notifications: [], onMarkSeen: vi.fn(), onDismissToast: dismiss };
    const { rerender, unmount } = render(<WechatSubscriptionNotifications {...props} toast={notification} />);
    act(() => vi.advanceTimersByTime(4_000));
    const next = { ...notification, notificationId: "wxn_newnotification" };
    rerender(<WechatSubscriptionNotifications {...props} toast={next} />);
    act(() => vi.advanceTimersByTime(1_000));
    expect(dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(4_000));
    expect(dismiss).toHaveBeenCalledOnce();

    rerender(<WechatSubscriptionNotifications {...props} toast={notification} />);
    act(() => vi.advanceTimersByTime(1_000));
    rerender(<WechatSubscriptionNotifications {...props} toast={{
      ...next, eventType: "subscription_failed", source: null,
      error: { code: "queue_paused", message: "queue paused", retryable: true },
    }} />);
    act(() => vi.advanceTimersByTime(10_000));
    expect(dismiss).toHaveBeenCalledOnce();
    expect(screen.getByRole("status", { name: "公众号订阅通知" })).toBeVisible();

    rerender(<WechatSubscriptionNotifications {...props} toast={notification} />);
    unmount();
    act(() => vi.advanceTimersByTime(5_000));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each(["toast", "inbox"] as const)("projects failed %s copy and copies only sanitized diagnostics", async (surface) => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const failure: WechatSubscriptionNotificationResource = {
      ...notification,
      eventType: "subscription_failed",
      title: "INTERNAL upstream failure",
      message: "token=private-notification-secret",
      source: null,
      error: { code: "source_identity_conflict", message: "identity mismatch token=private-error-secret", retryable: false },
    };
    const { rerender } = render(<WechatSubscriptionNotifications
      notifications={surface === "inbox" ? [failure] : []}
      onMarkSeen={vi.fn()}
      toast={surface === "toast" ? failure : null}
    />);
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法确认公众号身份");
    expect(screen.getByRole("alert")).toHaveTextContent("请复制问题详情联系技术支持");
    expect(screen.queryByText("INTERNAL upstream failure")).not.toBeInTheDocument();
    expect(screen.queryByText("token=private-notification-secret")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]?.[0]).toContain("原始代码：source_identity_conflict");
    expect(writeText.mock.calls[0]?.[0]).toContain("token=[REDACTED]");
    expect(writeText.mock.calls[0]?.[0]).not.toContain("private-error-secret");
    fireEvent.click(screen.getByRole("button", { name: "关闭错误信息" }));
    const polled = { ...failure, error: { ...failure.error! } };
    rerender(<WechatSubscriptionNotifications
      notifications={surface === "inbox" ? [polled] : []}
      onMarkSeen={vi.fn()}
      toast={surface === "toast" ? polled : null}
    />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const later = { ...polled, notificationId: "wxn_newnotification" };
    rerender(<WechatSubscriptionNotifications
      notifications={surface === "inbox" ? [later] : []}
      onMarkSeen={vi.fn()}
      toast={surface === "toast" ? later : null}
    />);
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法确认公众号身份");
  });

  it.each(["throw", "reject"] as const)("keeps failed mark-seen actions retryable after %s", async (failureKind) => {
    const error = new Error("mark seen failed");
    const markSeen = vi.fn(() => {
      if (failureKind === "throw") throw error;
      return Promise.reject(error);
    });
    render(
      <WechatSubscriptionNotifications
        notifications={[notification]}
        onMarkSeen={markSeen}
        toast={null}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "标为已读" }));
    });
    expect(markSeen).toHaveBeenCalledExactlyOnceWith(notification.notificationId);
    expect(screen.queryByText("已读")).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "标为已读" }));
    });
    expect(markSeen).toHaveBeenCalledTimes(2);
  });

  it("renders a feature inbox and marks unread records through the action", async () => {
    const markSeen = vi.fn(async () => undefined);
    const { rerender } = render(
      <WechatSubscriptionNotifications
        notifications={[notification]}
        onMarkSeen={markSeen}
        toast={null}
      />,
    );
    expect(screen.getByRole("heading", { name: "订阅通知" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "标为已读" }));
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith(notification.notificationId));

    rerender(
      <WechatSubscriptionNotifications
        notifications={[{ ...notification, seenAtMs: 2 }]}
        onMarkSeen={markSeen}
        toast={null}
      />,
    );
    expect(screen.getByText("已读")).toBeVisible();
    expect(screen.queryByRole("button", { name: "标为已读" })).not.toBeInTheDocument();
  });

  it("uses an in-app toast and never invokes an OS notification", () => {
    const dismiss = vi.fn();
    const nativeNotification = vi.fn();
    vi.stubGlobal("Notification", nativeNotification);
    render(
      <WechatSubscriptionNotifications
        notifications={[]}
        onDismissToast={dismiss}
        onMarkSeen={vi.fn()}
        toast={notification}
      />,
    );
    expect(screen.getByRole("status", { name: "公众号订阅通知" }))
      .toHaveTextContent("关注成功测试公众号已加入订阅");
    expect(nativeNotification).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭公众号订阅通知" }));
    expect(dismiss).toHaveBeenCalledOnce();
  });
});
