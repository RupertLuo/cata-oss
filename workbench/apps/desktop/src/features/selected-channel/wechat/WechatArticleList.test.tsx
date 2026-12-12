// Core regression: article interactions and latest-request scroll ownership.
// Fixture owner/isolation: this file owns channel samples, DOM and controlled completion promises.
// Trigger: changes to article filtering, rendering or async completion ownership.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/selected-channel/wechat/WechatArticleList.test.tsx
// Does not prove Backend authorization, real Desktop or native platform behavior.

// Boundary: Workbench Renderer Selected Channel article-list tests; verifies source identity, summaries, states, and actions.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WechatArticleList } from "./WechatArticleList";
import { WechatArticleFilters } from "./WechatArticleFilters";
import { WechatArticleRow } from "./WechatArticleRow";
import { WechatChannelPage } from "./WechatChannelPage";
import { initialWechatChannelState } from "../../../state/selected-channel/wechat/state";

vi.mock("../../../platform/NativeWebviewSurface", () => ({
  NativeWebviewSurface: ({ active }: { active: boolean }) => (
    <div aria-label="在线原文内容" data-active={String(active)} />
  ),
}));

afterEach(cleanup);

describe("WechatArticleList", () => {
  it("does not show the retired live-update notice above the working feed", () => {
    window.localStorage.removeItem("catalyst.selectedChannel.dismissedNotices");
    const channel = {
      ...initialWechatChannelState(),
      catalog: { categories: [], accounts: [] },
      catalogStatus: "ready" as const,
      articlesStatus: "ready" as const,
    };
    render(
      <WechatChannelPage
        active
        actions={{
          setFilters: vi.fn(), loadMore: vi.fn(), downloadArticle: vi.fn(),
          loadAccountAvatar: vi.fn(), loadContent: vi.fn(), loadSearchAvatar: vi.fn(),
          searchAccounts: vi.fn(), subscribe: vi.fn(), submitArticleLink: vi.fn(),
          unsubscribeHubSource: vi.fn(),
          markSubscriptionNotificationSeen: vi.fn(), dismissSubscriptionToast: vi.fn(),
          setSubscription: vi.fn(),
          setAllSubscriptions: vi.fn(), assignCategory: vi.fn(), createCategory: vi.fn(),
          updateCategory: vi.fn(), deleteCategory: vi.fn(), reorderCategories: vi.fn(),
        }}
        channel={channel}
      />,
    );

    expect(screen.queryByText("实时更新功能待开放，目前仅提供历史文章浏览"))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "关闭提示" }))
      .not.toBeInTheDocument();
    expect(screen.getByTestId("wechat-list-scroller")).toBeVisible();
  });

  it("passes page activity through the embedded reader", () => {
    const article = {
      articleId: "article-active", accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/active", title: "活动状态文章",
      summary: null,
      publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready" as const,
      parseError: null, downloadState: "notDownloaded" as const,
    };
    const channel = {
      ...initialWechatChannelState(),
      articles: [article],
      catalog: { categories: [], accounts: [] },
      catalogStatus: "ready" as const,
      articlesStatus: "ready" as const,
    };
    const actions = {
      setFilters: vi.fn(), loadMore: vi.fn(), downloadArticle: vi.fn(),
      loadAccountAvatar: vi.fn(), loadContent: vi.fn(), loadSearchAvatar: vi.fn(),
      searchAccounts: vi.fn(), subscribe: vi.fn(), submitArticleLink: vi.fn(),
      unsubscribeHubSource: vi.fn(),
      markSubscriptionNotificationSeen: vi.fn(), dismissSubscriptionToast: vi.fn(),
      setSubscription: vi.fn(),
      setAllSubscriptions: vi.fn(), assignCategory: vi.fn(), createCategory: vi.fn(),
      updateCategory: vi.fn(), deleteCategory: vi.fn(), reorderCategories: vi.fn(),
    };
    const view = render(<WechatChannelPage active={false} actions={actions} channel={channel} />);
    fireEvent.click(screen.getByRole("button", { name: "打开文章：活动状态文章" }));
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "false");

    view.rerender(<WechatChannelPage active actions={actions} channel={channel} />);
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "true");
  });

  it("keeps the selected article snapshot open when refreshed rows are replaced", () => {
    const article = {
      articleId: "article-pinned", accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/pinned", title: "固定阅读文章",
      summary: null, publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready" as const,
      parseError: null, downloadState: "notDownloaded" as const,
    };
    const actions = {
      setFilters: vi.fn(), loadMore: vi.fn(), downloadArticle: vi.fn(),
      loadAccountAvatar: vi.fn(), loadContent: vi.fn(), loadSearchAvatar: vi.fn(),
      searchAccounts: vi.fn(), subscribe: vi.fn(), submitArticleLink: vi.fn(),
      unsubscribeHubSource: vi.fn(),
      markSubscriptionNotificationSeen: vi.fn(), dismissSubscriptionToast: vi.fn(),
      setSubscription: vi.fn(),
      setAllSubscriptions: vi.fn(), assignCategory: vi.fn(), createCategory: vi.fn(),
      updateCategory: vi.fn(), deleteCategory: vi.fn(), reorderCategories: vi.fn(),
    };
    const channel = {
      ...initialWechatChannelState(), articles: [article],
      catalog: { categories: [], accounts: [] }, articlesStatus: "ready" as const,
    };
    const view = render(<WechatChannelPage active actions={actions} channel={channel} />);
    fireEvent.click(screen.getByRole("button", { name: "打开文章：固定阅读文章" }));

    view.rerender(<WechatChannelPage active actions={actions} channel={{ ...channel, articles: [] }} />);

    expect(screen.getByRole("region", { name: "微信公众号文章阅读器" })).toBeVisible();
    expect(screen.getByText("固定阅读文章")).toBeVisible();
  });

  it("keeps filters controlled and emits a complete next filter", () => {
    const onChange = vi.fn();
    render(
      <WechatArticleFilters
        accounts={[]}
        categories={[]}
        filters={{ categoryId: "category-1" }}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "按下载状态筛选" }));
    chooseOption("已下载");
    expect(onChange).toHaveBeenCalledWith({
      categoryId: "category-1",
      downloadState: "downloaded",
    });
    expect(screen.getByRole("combobox", { name: "文章排序" }))
      .toHaveTextContent("发布时间：最新优先");
    fireEvent.click(screen.getByRole("combobox", { name: "文章排序" }));
    chooseOption("发布时间：最早优先");
    expect(onChange).toHaveBeenLastCalledWith({
      categoryId: "category-1",
      sort: "publishedOldest",
    });
  });

  it("searches subscribed accounts locally before emitting a filter", () => {
    const onChange = vi.fn();
    render(
      <WechatArticleFilters
        accounts={[
          {
            accountId: "account-1", fakeid: "fakeid-1", nickname: "研究公众号", alias: "research",
            avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
            categoryId: "wechat-uncategorized", categoryAssignment: "user",
            subscribed: true, serverPresent: false, syncState: "waitingFirstSync",
            lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null,
          },
          {
            accountId: "account-2", fakeid: "fakeid-2", nickname: "未订阅公众号", alias: "other",
            avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
            categoryId: "wechat-uncategorized", categoryAssignment: "user",
            subscribed: false, serverPresent: false, syncState: "waitingFirstSync",
            lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null,
          },
        ]}
        categories={[]}
        filters={{}}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "按公众号筛选" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索按公众号筛选" }), {
      target: { value: "research" },
    });
    expect(screen.queryByRole("option", { name: "未订阅公众号" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "研究公众号" }));

    expect(onChange).toHaveBeenCalledWith({ accountId: "account-1" });
  });

  it("offers an explicit all-accounts choice and clears a selected account on reselect", () => {
    const onChange = vi.fn();
    const account = {
      accountId: "account-1", fakeid: "fakeid-1", nickname: "36氪Pro", alias: "research",
      avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
      categoryId: "wechat-uncategorized", categoryAssignment: "user" as const,
      subscribed: true, serverPresent: false, syncState: "waitingFirstSync" as const,
      lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null,
    };
    const view = render(
      <WechatArticleFilters
        accounts={[account]}
        categories={[]}
        filters={{}}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "按公众号筛选" }));
    const allAccountsOption = screen.getByRole("option", { name: "全部公众号" });
    expect(allAccountsOption).toHaveAttribute("aria-selected", "true");
    fireEvent.click(allAccountsOption);
    expect(onChange).toHaveBeenLastCalledWith({});

    view.rerender(
      <WechatArticleFilters
        accounts={[account]}
        categories={[]}
        filters={{ accountId: account.accountId }}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "按公众号筛选" }));
    fireEvent.click(screen.getByRole("option", { name: "36氪Pro" }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("scrolls only after the latest filter request settles", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const setFilters = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const channel = {
      ...initialWechatChannelState(),
      catalog: { categories: [], accounts: [] },
      catalogStatus: "ready" as const,
      articlesStatus: "ready" as const,
    };
    render(
      <WechatChannelPage
        active
        actions={{
          setFilters,
          loadMore: vi.fn(),
          downloadArticle: vi.fn(),
          loadAccountAvatar: vi.fn(),
          loadContent: vi.fn(),
          loadSearchAvatar: vi.fn(),
          searchAccounts: vi.fn(),
          subscribe: vi.fn(),
          submitArticleLink: vi.fn(),
          unsubscribeHubSource: vi.fn(),
          markSubscriptionNotificationSeen: vi.fn(),
          dismissSubscriptionToast: vi.fn(),
          setSubscription: vi.fn(),
          setAllSubscriptions: vi.fn(),
          assignCategory: vi.fn(),
          createCategory: vi.fn(),
          updateCategory: vi.fn(),
          deleteCategory: vi.fn(),
          reorderCategories: vi.fn(),
        }}
        channel={channel}
      />,
    );
    const scroller = screen.getByTestId("wechat-list-scroller");
    let scrollTop = 240;
    const writes: number[] = [];
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        writes.push(value);
      },
    });

    fireEvent.click(screen.getByRole("combobox", { name: "文章排序" }));
    chooseOption("发布时间：最早优先");
    fireEvent.click(screen.getByRole("combobox", { name: "按下载状态筛选" }));
    chooseOption("已下载");
    second.resolve();
    await waitFor(() => expect(writes).toEqual([0]));

    writes.length = 0;
    await act(async () => {
      first.reject(new Error("stale request"));
    });
    expect(writes).toEqual([]);
  });

  it("renders one article row without owning collection state", () => {
    const onOpen = vi.fn();
    const article = {
      articleId: "article-row", accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/row", title: "独立文章行",
      summary: "独立文章摘要",
      publishedAtMs: 1_783_861_260_000, discoveredAtMs: 2, parseStatus: "ready" as const,
      parseError: null, downloadState: "downloaded" as const,
    };
    const { rerender } = render(
      <WechatArticleRow
        account={{
          accountId: "account-1", fakeid: "fakeid", nickname: "研究公众号", alias: "",
          avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
          categoryId: "wechat-uncategorized", categoryAssignment: "user",
          subscribed: true, serverPresent: false, syncState: "waitingFirstSync",
          lastUpdateAttemptAtMs: null,
          lastUpdateSuccessAtMs: null, lastUpdateError: null,
        }}
        article={article}
        downloading={false}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /独立文章行/ }));
    expect(onOpen).toHaveBeenCalledWith(article);
    expect(screen.getByText("已下载")).toBeVisible();
    expect(screen.getByText("研究公众号")).toBeVisible();
    expect(screen.getByText("独立文章摘要")).toBeVisible();
    expect(screen.getByText("2026-07-12 21:01")).toBeVisible();
    rerender(
      <WechatArticleRow
        account={{
          accountId: "account-1", fakeid: "fakeid", nickname: "研究公众号", alias: "",
          avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
          categoryId: "wechat-uncategorized", categoryAssignment: "user",
          subscribed: true, serverPresent: false, syncState: "waitingFirstSync",
          lastUpdateAttemptAtMs: null,
          lastUpdateSuccessAtMs: null, lastUpdateError: null,
        }}
        article={{ ...article, publishedAtMs: null }}
        downloading={false}
        onOpen={onOpen}
      />,
    );
    expect(screen.queryByText("2026-07-12 21:01")).not.toBeInTheDocument();
  });

  it("shows online, downloaded, pending and failed article states in service order", () => {
    render(
      <WechatArticleList
        articleMutations={{}}
        accounts={[{
          accountId: "account-1", fakeid: "fakeid", nickname: "研究公众号", alias: "",
          avatarAvailable: false, discoveryUrl: null, serverCategoryId: null,
          categoryId: "wechat-uncategorized", categoryAssignment: "user",
          subscribed: true, serverPresent: false, syncState: "waitingFirstSync",
          lastUpdateAttemptAtMs: null,
          lastUpdateSuccessAtMs: null, lastUpdateError: null,
        }]}
        articles={[
          {
            articleId: "article-online", accountId: "account-1",
            originalUrl: "https://mp.weixin.qq.com/s/online", title: "在线文章",
            summary: "在线文章摘要",
            publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready",
            parseError: null, downloadState: "notDownloaded",
          },
          {
            articleId: "article-downloaded", accountId: "account-1",
            originalUrl: "https://mp.weixin.qq.com/s/downloaded", title: "已保存文章",
            summary: null,
            publishedAtMs: 1, discoveredAtMs: 1, parseStatus: "ready",
            parseError: null, downloadState: "downloaded",
          },
          {
            articleId: "article-pending", accountId: "account-1",
            originalUrl: "https://mp.weixin.qq.com/s/pending", title: null,
            summary: null,
            publishedAtMs: null, discoveredAtMs: 0, parseStatus: "pending",
            parseError: null, downloadState: "notDownloaded",
          },
          {
            articleId: "article-failed", accountId: "account-1",
            originalUrl: "https://mp.weixin.qq.com/s/failed", title: null,
            summary: null,
            publishedAtMs: null, discoveredAtMs: 0, parseStatus: "failed",
            parseError: "article_parse_failed", downloadState: "notDownloaded",
          },
        ]}
        emptyState="empty"
        loading={false}
        nextOffset={null}
        onLoadMore={vi.fn()}
      />,
    );

    const rows = screen.getAllByRole("article");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("在线文章"),
      expect.stringContaining("已保存文章"),
      expect.stringContaining("正在读取文章信息"),
      expect.stringContaining("文章信息读取失败"),
    ]);
    expect(within(rows[0]).getByText("在线 · 未下载")).toBeVisible();
    expect(within(rows[0]).getByText("在线文章摘要")).toBeVisible();
    expect(within(rows[1]).getByText("已下载")).toBeVisible();
  });

  it("downloads one online article explicitly and disables duplicates while busy", async () => {
    const onDownloadArticle = vi.fn(async () => undefined);
    const props = {
      accounts: [],
      articles: [{
        articleId: "article-online", accountId: "account-1",
        originalUrl: "https://mp.weixin.qq.com/s/online", title: "在线文章",
        summary: null,
        publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready" as const,
        parseError: null, downloadState: "notDownloaded" as const,
      }],
      loading: false,
      emptyState: "empty" as const,
      nextOffset: null,
      onDownloadArticle,
      onLoadMore: vi.fn(),
      onOpenArticle: vi.fn(),
    };
    const { rerender } = render(<WechatArticleList {...props} articleMutations={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "下载 在线文章" }));
    await waitFor(() => expect(onDownloadArticle).toHaveBeenCalledWith("article-online"));

    rerender(<WechatArticleList {...props} articleMutations={{ "article-online": "article.download:article-online" }} />);
    expect(screen.getByRole("button", { name: "下载 在线文章" })).toBeDisabled();
  });

  it("leaves download failure reporting to the single controller-owned notice", async () => {
    const onDownloadArticle = vi.fn(async () => { throw new Error("network"); });
    render(
      <WechatArticleList
        articleMutations={{}}
        accounts={[]}
        articles={[{
          articleId: "article-online", accountId: "account-1",
          originalUrl: "https://mp.weixin.qq.com/s/online", title: "在线文章",
          summary: null,
          publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready",
          parseError: null, downloadState: "notDownloaded",
        }]}
        emptyState="empty"
        loading={false}
        nextOffset={null}
        onDownloadArticle={onDownloadArticle}
        onLoadMore={vi.fn()}
        onOpenArticle={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "下载 在线文章" }));
    await waitFor(() => expect(onDownloadArticle).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(screen.getByRole("article")).getByText("在线 · 未下载")).toBeVisible();
  });

  it("shows the article account name for personal subscriptions absent from the catalog", () => {
    render(<WechatArticleList
      accounts={[]}
      articleMutations={{}}
      articles={[{
        articleId: "personal-article", accountId: "wechat-hub-account-personal",
        accountName: "QuantSeek",
        originalUrl: "https://mp.weixin.qq.com/s/personal", title: "个人订阅文章",
        summary: null, publishedAtMs: 2, discoveredAtMs: 2,
        parseStatus: "ready", parseError: null, downloadState: "notDownloaded",
      }]}
      emptyState="empty" loading={false} nextOffset={null} onLoadMore={vi.fn()}
    />);
    expect(screen.getByText("QuantSeek")).toBeVisible();
    expect(screen.queryByText("未知公众号")).not.toBeInTheDocument();
  });

  it("shows the waiting-first-sync empty state", () => {
    render(<WechatArticleList
      accounts={[]}
      articleMutations={{}}
      articles={[]}
      emptyState="waitingFirstSync"
      loading={false}
      nextOffset={null}
      onLoadMore={vi.fn()}
      refreshStatus={{
        status: "running", phase: "feeds", completed: 3, total: 10,
        summary: null, errorCode: null,
      }}
    />);
    expect(screen.getByText("正在进行首次同步")).toBeVisible();
    expect(screen.getByText("已处理 3 / 10 个公众号")).toBeVisible();
  });

  it("offers a fresh reload after the retained-page cap", () => {
    const onReloadLatest = vi.fn();
    render(<WechatArticleList
      accounts={[]}
      articleMutations={{}}
      articles={[]}
      capped
      emptyState="empty"
      loading={false}
      nextOffset={null}
      onLoadMore={vi.fn()}
      onReloadLatest={onReloadLatest}
    />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载最新文章" }));
    expect(onReloadLatest).toHaveBeenCalledOnce();
  });
});

function chooseOption(name: string) {
  const option = screen.getByRole("option", { name });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, reject, resolve };
}
