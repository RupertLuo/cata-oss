// Boundary: Renderer tests for the subscription drawer contract.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WechatCatalogResource } from "../../../local-backend/selected-channel/wechat";
import type { AppFailure } from "../../../local-backend/app-failure";
import {
  WechatConfigurationDrawer,
  type WechatConfigurationBusy,
} from "./WechatConfigurationDrawer";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const catalog: WechatCatalogResource = {
  categories: [
    {
      categoryId: "category-a", serverCategoryId: 1, serverName: "分类甲",
      displayName: "分类甲", origin: "server", localSortOrder: 0, hidden: false,
    },
    {
      categoryId: "category-b", serverCategoryId: 2, serverName: "分类乙",
      displayName: "分类乙", origin: "server", localSortOrder: 1, hidden: false,
    },
    {
      categoryId: "wechat-uncategorized", serverCategoryId: null, serverName: null,
      displayName: "未分类", origin: "system", localSortOrder: 2, hidden: false,
    },
  ],
  accounts: [
    {
      accountId: "account-1", fakeid: "fakeid-1", nickname: "甲公众号", alias: "alpha",
      avatarAvailable: false, discoveryUrl: null, serverCategoryId: 1, categoryId: "category-a",
      categoryAssignment: "server", subscribed: true, serverPresent: true,
      syncState: "current",
      lastUpdateAttemptAtMs: 1, lastUpdateSuccessAtMs: 1, lastUpdateError: null,
    },
    {
      accountId: "account-2", fakeid: "fakeid-2", nickname: "乙公众号", alias: "",
      avatarAvailable: false, discoveryUrl: null, serverCategoryId: 2, categoryId: "category-b",
      categoryAssignment: "server", subscribed: false, serverPresent: true,
      syncState: "waitingFirstSync",
      lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null,
    },
  ],
};

function setup(
  overrides: Record<string, unknown> = {},
  busy: WechatConfigurationBusy = { catalog: false, membership: {} },
) {
  const actions = {
    onAssignCategory: vi.fn(async () => undefined),
    onClose: vi.fn(),
    onDeleteCategory: vi.fn(async () => undefined),
    onLoadAccountAvatar: vi.fn(async () => "blob:catalyst/account"),
    onReorderCategories: vi.fn(async () => undefined),
    onSetAllSubscriptions: vi.fn(async () => undefined),
    onSetSubscription: vi.fn(async () => undefined),
    onSubscribe: vi.fn(async () => undefined),
    onSubmitArticleLink: vi.fn(async () => undefined),
    onUnsubscribeHubSource: vi.fn(async () => undefined),
    onMarkSubscriptionNotificationSeen: vi.fn(async () => undefined),
    onUpdateCategory: vi.fn(async () => undefined),
    ...overrides,
  };
  const view = render(
    <WechatConfigurationDrawer
      actions={actions}
      busy={busy}
      catalog={catalog}
      open
      selfSubscriptionEnabled
    />,
  );
  return Object.assign(actions, {
    rerenderBusy(nextBusy: WechatConfigurationBusy) {
      view.rerender(
        <WechatConfigurationDrawer
          actions={actions}
          busy={nextBusy}
          catalog={catalog}
          open
          selfSubscriptionEnabled
        />,
      );
    },
  });
}

describe("WechatConfigurationDrawer", () => {
  it("keeps the legacy catalog when self-subscription controls are disabled by the caller", () => {
    const actions = setup();
    cleanup();
    render(
      <WechatConfigurationDrawer
        actions={actions}
        busy={{ catalog: false, membership: {} }}
        catalog={catalog}
        open
      />,
    );

    expect(screen.getByRole("searchbox", { name: "筛选公众号目录" })).toBeVisible();
    expect(screen.queryByLabelText("自订阅公众号额度")).not.toBeInTheDocument();
    expect(screen.queryByText("粘贴公众号文章链接")).not.toBeInTheDocument();
  });

  it("shows the exact sanitized failure inside the active drawer", () => {
    const failure: AppFailure = {
      action: "Retry the rejected subscription.",
      code: "wechat_subscription_rejected",
      diagnostic: {
        source: "local-core",
        rawAction: null,
        rawCode: "raw_wechat_subscription_rejected",
        rawMessage: "Subscription quota exhausted.",
      },
      message: "Subscription rejected.",
      retryable: false,
      status: 409,
    };
    const actions = setup();
    cleanup();
    render(
      <WechatConfigurationDrawer
        actions={actions}
        busy={{ catalog: false, membership: {} }}
        catalog={catalog}
        failure={failure}
        open
      />,
    );

    expect(screen.getByRole("alert")).not.toHaveTextContent("Subscription quota exhausted.");
    expect(screen.getByText("raw_wechat_subscription_rejected")).not.toBeVisible();
  });
  it("mounts account cards only when their category is near the directory viewport", async () => {
    const observerCallbacks = new Map<string, IntersectionObserverCallback>();
    class ObserverStub {
      readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(element: Element) {
        observerCallbacks.set(element.getAttribute("aria-label") ?? "", this.callback);
      }
      disconnect() {}
      unobserve() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = "100% 0px";
      thresholds = [0];
    }
    vi.stubGlobal("IntersectionObserver", ObserverStub);
    const categories = Array.from({ length: 4 }, (_, index) => ({
      categoryId: `category-${index}`,
      serverCategoryId: index + 1,
      serverName: `分类${index}`,
      displayName: `分类${index}`,
      origin: "server" as const,
      localSortOrder: index,
      hidden: false,
    }));
    const accounts = categories.flatMap((category, categoryIndex) => (
      Array.from({ length: 3 }, (_, accountIndex) => ({
        accountId: `account-${categoryIndex}-${accountIndex}`,
        fakeid: `fakeid-${categoryIndex}-${accountIndex}`,
        nickname: categoryIndex === 3 && accountIndex === 2
          ? "唯一匹配"
          : `公众号${categoryIndex}-${accountIndex}`,
        alias: `alias-${categoryIndex}-${accountIndex}`,
        avatarAvailable: false,
        discoveryUrl: null,
        serverCategoryId: category.serverCategoryId,
        categoryId: category.categoryId,
        categoryAssignment: "server" as const,
        subscribed: accountIndex === 0,
        serverPresent: true,
        syncState: "current" as const,
        lastUpdateAttemptAtMs: null,
        lastUpdateSuccessAtMs: null,
        lastUpdateError: null,
      }))
    ));
    const actions = setup();
    cleanup();
    render(
      <WechatConfigurationDrawer
        actions={actions}
        busy={{ catalog: false, membership: {} }}
        catalog={{ categories, accounts }}
        open
      />,
    );

    const initialGroups = screen.getAllByRole("group");
    expect(initialGroups.map((group) => group.getAttribute("aria-label")))
      .toEqual(["分类0", "分类1", "分类2", "分类3"]);
    expect(screen.queryAllByRole("article")).toHaveLength(0);
    const placeholders = document.querySelectorAll<HTMLElement>(".wechat-account-grid-placeholder");
    expect(placeholders).toHaveLength(4);
    expect([...placeholders].every((placeholder) => Number.parseFloat(placeholder.style.minHeight) > 0))
      .toBe(true);

    const firstGroup = initialGroups[0];
    observerCallbacks.get("分类0")?.([
      { isIntersecting: true, target: firstGroup } as unknown as IntersectionObserverEntry,
    ], {} as IntersectionObserver);
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(3));

    const secondGroup = screen.getByRole("group", { name: "分类1" });
    observerCallbacks.get("分类1")?.([
      { isIntersecting: true, target: secondGroup } as unknown as IntersectionObserverEntry,
    ], {} as IntersectionObserver);
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(6));

    fireEvent.change(screen.getByRole("searchbox", { name: "筛选公众号目录" }), {
      target: { value: "唯一匹配" },
    });
    expect(screen.getAllByRole("article")).toHaveLength(1);
    fireEvent.change(screen.getByRole("searchbox", { name: "筛选公众号目录" }), {
      target: { value: "" },
    });
    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label")))
      .toEqual(["分类0", "分类1", "分类2", "分类3"]);
    expect(screen.getAllByRole("article")).toHaveLength(6);
  });

  it("locks only the account whose subscription is pending", () => {
    setup({}, {
      catalog: false,
      membership: { "account-2": "account.subscribe" },
    });

    const pending = screen.getByRole("button", { name: "添加订阅 乙公众号" });
    expect(pending).toBeDisabled();
    expect(pending).toHaveTextContent("添加中…");
    expect(screen.getByRole("button", { name: "移动甲公众号到分类" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "取消订阅 甲公众号" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "订阅全部" })).toBeDisabled();
  });

  it("shows cancellation progress only inside the current account dialog", () => {
    const actions = setup();
    fireEvent.click(screen.getByRole("button", { name: "取消订阅 甲公众号" }));
    actions.rerenderBusy({
      catalog: false,
      membership: { "account-1": "account.subscription" },
    });

    const confirmation = screen.getByRole("alertdialog", { name: "取消订阅甲公众号" });
    expect(within(confirmation).getByRole("button", { name: "取消中…" })).toBeDisabled();
    expect(within(confirmation).getByRole("button", { name: "返回" })).toBeDisabled();
  });

  it("keeps nested confirmations inside the drawer and Escape closes only the inner dialog", () => {
    const actions = setup();
    const drawer = screen.getByRole("dialog", { name: "订阅公众号" });

    fireEvent.click(screen.getByRole("button", { name: "取消订阅 甲公众号" }));
    const confirmation = screen.getByRole("alertdialog", { name: "取消订阅甲公众号" });

    expect(drawer).toContainElement(confirmation);
    fireEvent.keyDown(confirmation, { key: "Escape" });
    expect(screen.queryByRole("alertdialog", { name: "取消订阅甲公众号" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "订阅公众号" })).toBeVisible();
    expect(actions.onClose).not.toHaveBeenCalled();
  });

  it("uses only the loaded directory and does not expose server subscription search", () => {
    setup();
    const drawer = screen.getByRole("dialog", { name: "订阅公众号" });
    expect(drawer).toHaveClass("wechat-config-drawer");
    expect(drawer).toHaveAttribute("data-swipe-direction", "right");
    expect(screen.queryByText("WECHAT / CHANNELS")).not.toBeInTheDocument();
    expect(screen.queryByText(/已选 1 个公众号/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同步目录" })).not.toBeInTheDocument();
    expect(screen.queryByText("暂无微信号")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "筛选公众号目录" }), {
      target: { value: "甲" },
    });
    expect(screen.getByText("甲公众号")).toBeVisible();
    expect(screen.queryByText("乙公众号")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新增订阅" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建分类" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "搜索服务器公众号" }))
      .not.toBeInTheDocument();
  });

  it("requires confirmation to unsubscribe and preserves history by default", async () => {
    const actions = setup();
    fireEvent.click(screen.getByRole("button", { name: "取消订阅 甲公众号" }));
    const confirmation = screen.getByRole("alertdialog", { name: "取消订阅甲公众号" });
    expect(within(confirmation).getByText(/历史文章默认保留/)).toBeVisible();
    const clearHistory = within(confirmation).getByRole("checkbox", {
      name: "同时清空本地历史文章",
    });
    expect(clearHistory).toHaveAttribute("data-catalyst-checkbox");
    expect(clearHistory).not.toBeChecked();
    fireEvent.click(within(confirmation).getByRole("button", { name: "确认取消订阅" }));
    await waitFor(() => expect(actions.onSetSubscription).toHaveBeenCalledWith(
      "account-1",
      { subscribed: false, clearHistory: false },
    ));
  });

  it("only clears history after the user explicitly checks the destructive option", async () => {
    const actions = setup();
    fireEvent.click(screen.getByRole("button", { name: "取消订阅 甲公众号" }));
    const confirmation = screen.getByRole("alertdialog", { name: "取消订阅甲公众号" });
    fireEvent.click(within(confirmation).getByRole("checkbox", { name: "同时清空本地历史文章" }));
    fireEvent.click(within(confirmation).getByRole("button", { name: "确认取消订阅" }));
    await waitFor(() => expect(actions.onSetSubscription).toHaveBeenCalledWith(
      "account-1",
      { subscribed: false, clearHistory: true },
    ));
  });

  it("applies global membership only from the all-accounts management view", async () => {
    const actions = setup();
    fireEvent.click(screen.getByRole("button", { name: "订阅全部" }));
    await waitFor(() => expect(actions.onSetAllSubscriptions).toHaveBeenCalledWith({
      subscribed: true,
      clearHistory: false,
    }));
    await waitFor(() => expect(
      screen.getByRole("button", { name: "取消全部订阅" }),
    ).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "取消全部订阅" }));
    const confirmation = screen.getByRole("alertdialog", { name: "取消全部订阅" });
    const clear = within(confirmation).getByRole("checkbox", { name: "同时清空全部公众号历史内容" });
    expect(clear).not.toBeChecked();
    fireEvent.click(within(confirmation).getByRole("button", { name: "确认取消全部订阅" }));
    await waitFor(() => expect(actions.onSetAllSubscriptions).toHaveBeenCalledWith({
      subscribed: false,
      clearHistory: false,
    }));
    await waitFor(() => expect(
      screen.queryByRole("alertdialog", { name: "取消全部订阅" }),
    ).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "取消全部订阅" }));
    const destructiveConfirmation = screen.getByRole("alertdialog", { name: "取消全部订阅" });
    fireEvent.click(within(destructiveConfirmation).getByRole("checkbox", {
      name: "同时清空全部公众号历史内容",
    }));
    expect(within(destructiveConfirmation).getByText(/无法恢复/)).toBeVisible();
    fireEvent.click(within(destructiveConfirmation).getByRole("button", { name: "确认取消全部订阅" }));
    await waitFor(() => expect(actions.onSetAllSubscriptions).toHaveBeenCalledWith({
      subscribed: false,
      clearHistory: true,
    }));
    await waitFor(() => expect(
      screen.queryByRole("alertdialog", { name: "取消全部订阅" }),
    ).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /我的关注/ }));
    expect(screen.queryByRole("button", { name: "订阅全部" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消全部订阅" })).not.toBeInTheDocument();
  });

  it("places account-scoped subscriptions in a fixed personalized directory group", () => {
    const actions = setup();
    cleanup();
    render(
      <WechatConfigurationDrawer
        actions={actions}
        busy={{ catalog: false, membership: {} }}
        catalog={catalog}
        memberships={[{
          source: {
            sourceId: "wxs_abcdefghijklmnop",
            displayName: "QuantSeek",
            state: "active",
          },
          origin: "userLink",
          createdAtMs: 1,
        }]}
        open
        quota={{ used: 1, limit: 20 }}
        selfSubscriptionEnabled
      />,
    );

    expect(screen.queryByRole("heading", { name: "我的关注" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "我的关注 2" })).toBeVisible();
    expect(screen.getByRole("group", { name: "个性化关注" })).toBeVisible();
    expect(screen.getAllByText("1 / 20")).toHaveLength(2);
    expect(screen.getByText("QuantSeek")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "个性化关注 1 / 20" }));
    expect(screen.getByRole("group", { name: "个性化关注" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "分类甲" })).not.toBeInTheDocument();
  });

  it("keeps filtered views read-only and restores focus on Escape", () => {
    const opener = document.createElement("button");
    opener.textContent = "open";
    document.body.append(opener);
    opener.focus();
    const actions = setup();
    const filter = screen.getByRole("button", { name: "分类甲 1" });
    expect(filter).not.toHaveAttribute("draggable");
    fireEvent.click(filter);
    const group = screen.getByRole("group", { name: "分类甲" });
    expect(group).toBeVisible();
    expect(group).not.toHaveAttribute("draggable");
    expect(screen.queryByRole("button", { name: "重命名 分类甲" })).not.toBeInTheDocument();
    expect(screen.getByText("甲公众号").closest("article")).not.toHaveAttribute("draggable");
    expect(screen.queryByRole("button", { name: "新建分类" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同步目录" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新增订阅" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "分类乙" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "订阅公众号" }), { key: "Escape" });
    expect(actions.onClose).toHaveBeenCalledOnce();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it("moves accounts only through the explicit category menu", async () => {
    const actions = setup();
    expect(screen.getByText("乙公众号").closest("article")).not.toHaveAttribute("draggable");
    expect(screen.queryByRole("button", { name: /拖动/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移动乙公众号到分类" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "分类甲" }));
    await waitFor(() => expect(actions.onAssignCategory).toHaveBeenCalledWith(
      "account-2",
      { categoryId: "category-a", followServer: false },
    ));
  });

  it("renames and safely deletes user-visible categories", async () => {
    const actions = setup();
    fireEvent.click(screen.getByRole("button", { name: "重命名 分类甲" }));
    const rename = screen.getByRole("textbox", { name: "重命名 分类甲" });
    fireEvent.change(rename, { target: { value: "重点关注" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    await waitFor(() => expect(actions.onUpdateCategory).toHaveBeenCalledWith(
      "category-a",
      "重点关注",
    ));

    await waitFor(() => expect(
      screen.getByRole("button", { name: "删除 分类乙" }),
    ).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "删除 分类乙" }));
    const confirmation = await screen.findByRole("alertdialog", { name: "删除分类分类乙" });
    expect(within(confirmation).getByText(/移到“未分类”/)).toBeVisible();
    fireEvent.click(within(confirmation).getByRole("button", { name: "删除分类" }));
    await waitFor(() => expect(actions.onDeleteCategory).toHaveBeenCalledWith("category-b"));
  });
});
