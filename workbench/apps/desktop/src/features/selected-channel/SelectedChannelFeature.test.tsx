import { financingPage } from "../financing/financing.test-fixtures";
// Boundary: Renderer tests for selected-channel feature behavior.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initialSelectedChannelState } from "../../state/selected-channel";
import {
  SelectedChannelFeature,
  type SelectedChannelFeatureBinding,
} from "./SelectedChannelFeature";
import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import { sampleEvent } from "../home-feed/home-feed.test-fixtures";
import { LibraryProvider, sourceKey } from "../library/LibraryContext";
import { initialTransferStationState } from "../../state/transfer-station/state";
import type { TransferStationItem, TransferSourceRef } from "../../local-backend/transfer-station";
import type { TransferStationBinding } from "../transfer-station";
import type { AppFailure } from "../../local-backend/app-failure";
import { sampleReport, sampleReportsBinding } from "../market/market-report.test-fixtures";

const qccSurfaceActive = vi.hoisted(() => vi.fn());

vi.mock("../../platform/NativeWebviewSurface", () => ({
  NativeWebviewSurface: ({ active, url }: { active: boolean; url: string }) => (
    <div aria-label="在线原文内容" data-active={String(active)} data-url={url} />
  ),
}));

vi.mock("../../platform/QccLoginSurface", () => ({
  QccLoginSurface: ({ active }: { active: boolean }) => {
    qccSurfaceActive(active);
    return <div aria-label="企查查登录页面" data-active={String(active)} />;
  },
}));

vi.mock("./home/HomeConversationWorkspace", () => ({
  HomeConversationWorkspace: ({ active, installFrozen, recoveryRevision }: {
    active: boolean; installFrozen?: boolean; recoveryRevision?: number;
  }) => (
    <div
      aria-label="精选频道首页工作区"
      data-active={String(active)}
      data-frozen={String(installFrozen)}
      data-recovery-revision={recoveryRevision}
    />
  ),
}));

afterEach(() => {
  cleanup();
  qccSurfaceActive.mockClear();
});

function binding(): SelectedChannelFeatureBinding {
  const state = initialSelectedChannelState();
  return {
    authorityKey: "service-1:1:active:account-1",
    home: {
      state: state.home,
      actions: {
        delete: vi.fn(),
        guideTurn: vi.fn(),
        load: vi.fn(async () => undefined),
        newDraft: vi.fn(),
        rename: vi.fn(),
        rerun: vi.fn(),
        select: vi.fn(),
        start: vi.fn(),
        startSideConversation: vi.fn(),
        startSideTurn: vi.fn(),
        startTurn: vi.fn(),
      },
    },
    followedCompanies: {
      state: state.followedCompanies,
      actions: {
        checkLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        confirm: vi.fn(),
        finishLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        load: vi.fn(async () => undefined),
        loadMoreCompanies: vi.fn(),
        loadMoreEvents: vi.fn(),
        loadCompany: vi.fn(),
        loadModuleRows: vi.fn(),
        prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
        resumeUpdate: vi.fn(),
        search: vi.fn(async () => ({ searchSessionId: "search", groups: [] })),
        startUpdate: vi.fn(),
        stopUpdate: vi.fn(),
        unfollow: vi.fn(),
      },
    },
    rss: {
      state: state.rss,
      actions: {
        load: vi.fn(async () => undefined),
        loadMore: vi.fn(),
        setCategory: vi.fn(),
        setSourceGroup: vi.fn(),
      },
    },
    wechat: {
      state: {
        ...state.wechat,
        catalog: {
          categories: [{
            categoryId: "wechat-uncategorized",
            serverCategoryId: null,
            serverName: null,
            displayName: "未分类",
            origin: "system",
            localSortOrder: 0,
            hidden: false,
          }],
          accounts: [],
        },
        catalogStatus: "ready",
        articlesStatus: "ready",
      },
      actions: {
        assignCategory: vi.fn(),
        createCategory: vi.fn(),
        deleteCategory: vi.fn(),
        downloadArticle: vi.fn(async () => { throw new Error("unused"); }),
        loadAccountAvatar: vi.fn(),
        loadContent: vi.fn(async () => ({ html: "" })),
        load: vi.fn(async () => undefined),
        loadMore: vi.fn(),
        loadSearchAvatar: vi.fn(),
        reorderCategories: vi.fn(),
        searchAccounts: vi.fn(),
        setAllSubscriptions: vi.fn(),
        setFilters: vi.fn(),
        setSubscription: vi.fn(),
        subscribe: vi.fn(),
        submitArticleLink: vi.fn(),
        unsubscribeHubSource: vi.fn(),
        markSubscriptionNotificationSeen: vi.fn(),
        dismissSubscriptionToast: vi.fn(),
        updateCategory: vi.fn(),
      },
    },
  };
}

function conversation(): SelectedChannelConversationBinding {
  return {
    capabilities: [],
    interactions: [],
    models: [],
    onInterrupt: vi.fn(),
    onPrewarm: vi.fn(async () => undefined),
    onRespond: vi.fn(async () => undefined),
    onSelectModel: vi.fn(),
    onSelectReasoningEffort: vi.fn(),
    selectedModelId: null,
    settings: null,
    threads: {},
  };
}

describe("SelectedChannelFeature", () => {
  it("opens financing lazily and clears the previous account's records on account switch", async () => {
    const selectedChannel = binding();
    const query = vi.fn(async () => financingPage());
    selectedChannel.home.actions.financing = query;
    const view = render(<SelectedChannelFeature binding={selectedChannel} conversation={conversation()} />);
    expect(query).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "融资事件" }));
    await screen.findByRole("button", { name: "查看示例半导体融资详情" });
    expect(screen.getByRole("tab", { name: "融资事件" })).toHaveAttribute("aria-selected", "true");
    query.mockImplementation(() => new Promise(() => {}));
    view.rerender(<SelectedChannelFeature binding={{ ...selectedChannel, authorityKey: "service-1:2:active:account-2" }} conversation={conversation()} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "查看示例半导体融资详情" })).toBeNull());
  });

  it("retains market quotes when returning from another tab", async () => {
    const selectedChannel = binding();
    selectedChannel.home.actions.marketWatchlist = vi.fn(async () => ({ revision: 1, symbols: [{ code: "600519.SH", name: "贵州茅台" }] }));
    const read = vi.fn<NonNullable<typeof selectedChannel.home.actions.marketSeries>>(async (code, interval) => ({ code, interval, currency: "CNY", source: "Fixture", fetchedAt: Date.now(), bars: [{ time: "20260911", open: 1280, high: 1290, low: 1270, close: 1275.16, volume: 100, amount: 127516 }] }));
    selectedChannel.home.actions.marketSeries = read;
    const view = render(<SelectedChannelFeature binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "看盘" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).toHaveTextContent("1,275.16"));
    fireEvent.click(screen.getByRole("tab", { name: "为你推荐" }));
    read.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole("tab", { name: "看盘" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).toHaveTextContent("1,275.16"));
    view.rerender(<SelectedChannelFeature binding={{ ...selectedChannel, authorityKey: "service-1:2:active:account-2" }} conversation={conversation()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "贵州茅台 600519.SH" })).not.toHaveTextContent("1,275.16"));
  });

  it.each(["dangerFullAccess", "workspaceWrite"] as const)("starts market research with the selected model and %s permissions", async sandbox => {
    const selectedChannel = binding();
    const currentConversation = conversation();
    currentConversation.models = [{ modelId: "deepseek/deepseek-v4-pro", modelProvider: "catalyst", displayName: "DeepSeek", providerDisplayName: "DeepSeek", providerId: "deepseek", supportedReasoningEfforts: ["high", "max"], defaultReasoningEffort: "high" }];
    currentConversation.selectedModelId = "deepseek/deepseek-v4-pro";
    const approvalPolicy = sandbox === "dangerFullAccess" ? "never" : "onRequest";
    currentConversation.settings = { revision: 1, appearance: { theme: "catalyst", language: "zh-CN" }, privacy: { showReasoning: true }, permissions: { approvalPolicy, sandbox } };
    selectedChannel.home.actions.marketWatchlist = vi.fn(async () => ({ revision: 1, symbols: [{ code: "600519.SH", name: "贵州茅台" }] }));
    selectedChannel.home.actions.marketSeries = vi.fn<NonNullable<typeof selectedChannel.home.actions.marketSeries>>(async (code, interval) => ({ code, interval, currency: "CNY", source: "Tushare / daily", fetchedAt: 1, bars: [{ time: "20260911", open: 1280, high: 1290, low: 1270, close: 1275.16, volume: 100, amount: 127516 }] }));
    const start = vi.fn<NonNullable<import("./SelectedChannelFeature").SelectedChannelFeatureProps["onStartConversation"]>>(async () => {});
    const reports = sampleReportsBinding();
    const report = sampleReport({ title: "贵州茅台：年度业绩点评", tsCode: "600519.SH", securityName: "贵州茅台" });
    reports.actions.findReports = vi.fn<NonNullable<typeof reports.actions.findReports>>(async () => ({ data: [report], nextCursor: null, source: "cloud" }));
    render(<SelectedChannelFeature binding={selectedChannel} conversation={currentConversation} onStartConversation={start} researchRepository={{ authorityKey: "reports-account-1", brokerReports: reports }} />);
    expect(within(screen.getByRole("tab", { name: "看盘" })).getByText("Beta")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "看盘" }));
    await screen.findByRole("img", { name: /K线图/ });
    await screen.findByRole("button", { name: "相关研报 1" });
    expect(selectedChannel.home.actions.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "结合行情继续研究" }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(screen.queryByText("研究对话未能创建，请重试。")).toBeNull();
    expect(start).toHaveBeenCalledExactlyOnceWith({
      modelId: currentConversation.selectedModelId, reasoningEffort: "high",
      permissionMode: sandbox === "dangerFullAccess" ? "fullAccess" : "ask",
      prompt: expect.stringContaining("贵州茅台（600519.SH）"), skills: [], attachments: [],
    });
    expect(start.mock.calls[0][0].prompt).toContain("1275.16 CNY");
    expect(start.mock.calls[0][0].prompt).toContain(report.title);
    expect(selectedChannel.home.actions.start).not.toHaveBeenCalled();
  });

  it("does not submit market research until the selected model is ready", async () => {
    const selectedChannel = binding();
    selectedChannel.home.actions.marketWatchlist = vi.fn(async () => ({ revision: 1, symbols: [{ code: "600519.SH", name: "贵州茅台" }] }));
    selectedChannel.home.actions.marketSeries = vi.fn<NonNullable<typeof selectedChannel.home.actions.marketSeries>>(async (code, interval) => ({ code, interval, currency: "CNY", source: "Tushare / daily", fetchedAt: 1, bars: [] }));
    render(<SelectedChannelFeature binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "看盘" }));
    const button = await screen.findByRole("button", { name: "结合行情继续研究" });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    expect(await screen.findByText("研究模型尚未就绪，请选择可用模型后重试。")).toBeVisible();
    expect(selectedChannel.home.actions.start).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "看盘" })).toHaveAttribute("aria-selected", "true");
  });

  it("opens the recommendation homepage with library tabs and retains available sources after partial failure", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.actions.load = vi.fn(async () => { throw new Error("offline"); });
    selectedChannel.rss.state.articles = [{
      articleId: "rss-1", sourceId: "industry", sourceName: "行业周报", category: "半导体",
      originalUrl: "https://example.org/article", title: "芯片产能跟踪", author: null,
      publishedAtMs: 1, firstSeenAtMs: 1,
    }];
    render(<StrictMode><SelectedChannelFeature binding={selectedChannel} conversation={conversation()} /></StrictMode>);
    expect(screen.getByRole("tab", { name: "为你推荐" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "已收藏" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Readlist" })).toBeVisible();
    await waitFor(() => expect(screen.queryByLabelText("正在加载推荐")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "阅读：芯片产能跟踪" })).toBeVisible();
    expect(selectedChannel.home.actions.load).not.toHaveBeenCalled();
    screen.getByRole("region", { name: "聚合推荐" }).scrollTop = 420;
    fireEvent.click(screen.getByRole("button", { name: "阅读：芯片产能跟踪" }));
    fireEvent.click(screen.getByRole("button", { name: "返回推荐" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "聚合推荐" }).scrollTop).toBe(420));
    fireEvent.click(screen.getByRole("button", { name: "阅读：芯片产能跟踪" }));
    expect(screen.getByRole("region", { name: "事件详情" })).toBeVisible();
    expect(screen.queryByText("AI 生成主题配图 · 非新闻现场")).toBeNull();
    expect(screen.getByRole("link", { name: /行业周报/ })).toHaveAttribute("href", "https://example.org/article");
    fireEvent.click(screen.getByRole("button", { name: "继续研究" }));
    expect(screen.getByRole("button", { name: "继续研究" })).toBeDisabled();
    expect(selectedChannel.home.actions.start).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "为你推荐" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps 7x24 exclusively in the right timeline even with a stale mixed feed", async () => {
    const selectedChannel=binding();
    const source={id:"flash-1",kind:"flash" as const,sourceName:"新浪财经",title:"独立快讯",summary:"独立快讯",url:"https://finance.sina.com.cn/7x24/test",publishedAt:1};
    selectedChannel.home.actions.readFeed=vi.fn(async()=>({revision:1,status:"ready" as const,failure:null,sourceWarnings:[],updatedAtMs:1,events:[{id:"old-flash-event",title:source.title,category:"快讯",summary:null,analysis:null,sources:[source],heat:40,score:40,reason:"旧缓存"}],flash:{items:[source],updatedAtMs:1,failure:null}}));
    render(<SelectedChannelFeature binding={selectedChannel} conversation={conversation()} />);
    await waitFor(()=>expect(screen.getByRole("link",{name:"独立快讯"})).toBeVisible());
    expect(screen.queryByRole("button",{name:"阅读：独立快讯"})).toBeNull();
    expect(within(screen.getByRole("group",{name:"推荐来源"})).queryByRole("button",{name:"7×24"})).toBeNull();
  });

  it("finishes homepage loading under StrictMode even when the source list is empty", async () => {
    render(<StrictMode><SelectedChannelFeature binding={binding()} conversation={conversation()} /></StrictMode>);
    await waitFor(() => expect(screen.queryByLabelText("正在加载推荐")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "从你的关注，开始聚合" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "已收藏" }));
    expect(screen.queryByRole("group", { name: "收藏类型" })).toBeNull();
    expect(screen.getByText("资料服务暂不可用，请稍后重试。")).toBeVisible();
  });

  it("removes the research workspace and keeps information source management separate", async () => {
    const api = binding();
    render(<SelectedChannelFeature binding={api} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("button", { name: "管理信息源" }));
    expect(screen.queryByRole("tab", { name: "研究对话" })).toBeNull();
    expect(screen.queryByLabelText("精选频道首页工作区")).toBeNull();
    expect(screen.getByRole("tab", { name: "微信公众号" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(api.wechat.actions.load).toHaveBeenCalled());
    expect(api.home.actions.load).not.toHaveBeenCalled();
  });

  it("shows localized WeChat unavailability without exposing backend diagnostics", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.state.catalogFailure = {
      ...failure("selected_channel_unavailable"),
      message: "微信公众号功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    };
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("微信公众号功能暂时不可用。");
    expect(alert).toHaveTextContent("请重启 Cata 后重试。");
    expect(alert).not.toHaveTextContent("selected_channel_unavailable raw detail");
    expect(alert).not.toHaveTextContent("raw_selected_channel_unavailable");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("deduplicates shared WeChat capability failures across read and mutation lanes", async () => {
    const selectedChannel = binding();
    const unavailable = {
      ...failure("selected_channel_unavailable"),
      message: "微信公众号功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    };
    selectedChannel.wechat.state.catalogFailure = unavailable;
    selectedChannel.wechat.state.articlesFailure = unavailable;
    selectedChannel.wechat.state.refreshStatusFailure = unavailable;
    selectedChannel.wechat.state.catalogMutationFailure = unavailable;
    selectedChannel.wechat.state.membershipFailures = { "account-1": unavailable };
    selectedChannel.wechat.state.articleFailures = { "article-1": unavailable };
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    expect(await screen.findAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "selected_channel_unavailable",
    );
    vi.mocked(selectedChannel.wechat.actions.load).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "重新加载微信公众号" }));
    expect(selectedChannel.wechat.actions.load).toHaveBeenCalledOnce();
  });

  it("keeps distinct simultaneous WeChat lane failures visible", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.state.catalogFailure = failure("wechat_catalog_failed");
    selectedChannel.wechat.state.articlesFailure = failure("wechat_articles_failed");
    selectedChannel.wechat.state.catalogMutationFailure = failure("wechat_catalog_mutation_failed");
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    expect(await screen.findAllByRole("alert")).toHaveLength(3);
    expect(screen.getAllByRole("alert").map((alert) => alert.dataset.errorCode)).toEqual([
      "wechat_catalog_failed",
      "wechat_articles_failed",
      "wechat_catalog_mutation_failed",
    ]);
  });

  it("shows a passive notice on Followed Companies without mounting or loading the tab", async () => {
    const selectedChannel = binding();
    selectedChannel.followedCompanies.state.updateStatus = {
      status: "waitingForUser",
      runId: "run-1",
      totalCompanies: 1,
      completedCompanies: 0,
      currentCompanyName: "企业",
      currentModule: "shareholders",
      stopRequested: false,
      errorCode: "human_verification_required",
      startedAtMs: 1,
      finishedAtMs: null,
    };
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    const tab = screen.getByRole("tab", { name: "关注企业" });
    expect(tab.querySelector(".selected-channel-tab-notice")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(selectedChannel.home.actions.load).not.toHaveBeenCalled();
    expect(selectedChannel.followedCompanies.actions.load).not.toHaveBeenCalled();
    expect(screen.queryByTestId("followed-companies-page")).not.toBeInTheDocument();
  });

  it("retries a tab load after its first activation failed", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.actions.load = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    await waitFor(() => expect(selectedChannel.wechat.actions.load).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    await waitFor(() => expect(selectedChannel.wechat.actions.load).toHaveBeenCalledTimes(2));
  });

  it("does not retry a failed Followed Companies load until the tab is revisited", async () => {
    const selectedChannel = binding();
    selectedChannel.followedCompanies.actions.load = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    const view = render(
      <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledOnce());

    const rerenderedBinding = {
      ...selectedChannel,
      followedCompanies: {
        ...selectedChannel.followedCompanies,
        state: { ...selectedChannel.followedCompanies.state },
      },
    };
    view.rerender(
      <SelectedChannelFeature initialTab="wechat" binding={rerenderedBinding} conversation={conversation()} />,
    );
    view.rerender(
      <SelectedChannelFeature initialTab="wechat"
        binding={{
          ...rerenderedBinding,
          followedCompanies: {
            ...rerenderedBinding.followedCompanies,
            state: { ...rerenderedBinding.followedCompanies.state },
          },
        }}
        conversation={conversation()}
      />,
    );
    await act(async () => undefined);

    expect(selectedChannel.followedCompanies.actions.load).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));

    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledTimes(2));
  });

  it("keeps a manually retried WeChat tab loaded when the user revisits it", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.actions.load = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    selectedChannel.wechat.state.catalogFailure = failure("offline");
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    await waitFor(() => expect(selectedChannel.wechat.actions.load).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "重新加载微信公众号" }));
    await waitFor(() => expect(selectedChannel.wechat.actions.load).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    await act(async () => undefined);

    expect(selectedChannel.wechat.actions.load).toHaveBeenCalledTimes(2);
  });

  it("keeps a manually retried RSS tab loaded when the user revisits it", async () => {
    const selectedChannel = binding();
    selectedChannel.rss.actions.load = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    selectedChannel.rss.state.catalogFailure = failure("offline");
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    await waitFor(() => expect(selectedChannel.rss.actions.load).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "重新加载行业信息" }));
    await waitFor(() => expect(selectedChannel.rss.actions.load).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    await act(async () => undefined);

    expect(selectedChannel.rss.actions.load).toHaveBeenCalledTimes(2);
  });

  it("keeps a manually retried Followed Companies tab loaded when revisited", async () => {
    const selectedChannel = binding();
    selectedChannel.followedCompanies.actions.load = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    selectedChannel.followedCompanies.state.reads.login = {
      status: "error",
      failure: failure("offline"),
    };
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);

    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "重新加载关注企业" }));
    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    await act(async () => undefined);

    expect(selectedChannel.followedCompanies.actions.load).toHaveBeenCalledTimes(2);
  });

  it("retains a running company update while the user visits WeChat", async () => {
    const selectedChannel = binding();
    selectedChannel.followedCompanies.state.updateStatus = {
      status: "running",
      runId: "run-1",
      totalCompanies: 2,
      completedCompanies: 2,
      currentCompanyName: "企业乙",
      currentModule: "changeRecords",
      stopRequested: false,
      errorCode: null,
      startedAtMs: 1,
      finishedAtMs: null,
    };
    render(
      <SelectedChannelFeature initialTab="wechat"
        binding={selectedChannel}
        conversation={conversation()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    const panel = await screen.findByTestId("followed-companies-page");
    expect(panel).toHaveTextContent("企业乙");
    expect(panel).toHaveTextContent("变更记录");
    expect(panel).toHaveTextContent("2 / 2");

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    expect(panel).toHaveAttribute("hidden");

    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    expect(screen.getByTestId("followed-companies-page")).toBe(panel);
    expect(panel).not.toHaveAttribute("hidden");
    expect(panel).toHaveTextContent("2 / 2");
  });

  it("routes WeChat actions below its unchanged toolbar", async () => {
    const selectedChannel = binding();
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    expect(screen.queryByText("CATALYST / 精选频道")).toBeNull();

    const toolbar = screen.getByRole("toolbar", { name: "微信公众号文章工具栏" });
    expect(within(toolbar).getByLabelText("按分类筛选")).toBeVisible();
    expect(within(toolbar).getByLabelText("按公众号筛选")).toBeVisible();
    expect(within(toolbar).getByLabelText("按下载状态筛选")).toBeVisible();
    expect(within(toolbar).getByRole("button", { name: "订阅公众号" })).toBeVisible();
    expect(within(toolbar).queryByRole("button", { name: "更新文章" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "首次订阅公众号" })).toBeVisible();
    expect(screen.getByText("从平台提供的公众号中选择订阅；首次订阅完成后会自动同步最新文章。"))
      .toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "立即订阅公众号" }));
    expect(screen.getByRole("dialog", { name: "订阅公众号" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "筛选公众号目录" }))
      .toHaveFocus());
    expect(screen.queryByRole("searchbox", { name: "搜索服务器公众号" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新增订阅" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收起订阅公众号" }));

    fireEvent.click(screen.getByRole("combobox", { name: "按下载状态筛选" }));
    const downloaded = screen.getByRole("option", { name: "已下载" });
    fireEvent.pointerDown(downloaded, { pointerType: "mouse" });
    fireEvent.click(downloaded);
    expect(selectedChannel.wechat.actions.setFilters).toHaveBeenCalledWith({
      downloadState: "downloaded",
    });
  });

  it("lazily loads source tabs once in StrictMode and supports keyboard navigation", async () => {
    const api = binding();
    render(<StrictMode><SelectedChannelFeature initialTab="wechat" binding={api} conversation={conversation()} /></StrictMode>);
    const wechat = screen.getByRole("tab", { name: "微信公众号" });
    const companies = screen.getByRole("tab", { name: "关注企业" });
    await waitFor(() => expect(api.wechat.actions.load).toHaveBeenCalledOnce());
    expect(api.followedCompanies.actions.load).not.toHaveBeenCalled();
    wechat.focus();
    fireEvent.keyDown(wechat, { key: "ArrowRight" });
    expect(companies).toHaveFocus();
    expect(companies).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(api.followedCompanies.actions.load).toHaveBeenCalledOnce());
    fireEvent.keyDown(companies, { key: "Home" });
    expect(wechat).toHaveFocus();
    expect(wechat).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("followed-companies-page")).toBeInTheDocument();
    fireEvent.click(companies);
    expect(api.followedCompanies.actions.load).toHaveBeenCalledOnce();
    expect(api.wechat.actions.load).toHaveBeenCalledOnce();
    expect(api.home.actions.load).not.toHaveBeenCalled();
  });

  it("keeps the WeChat reader mounted and passes inactive state to its native surface", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.state.articles = [{
      articleId: "article-online",
      accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/article-online",
      title: "在线原文文章",
      summary: null,
      publishedAtMs: 1,
      discoveredAtMs: 1,
      parseStatus: "ready",
      parseError: null,
      downloadState: "notDownloaded",
    }];
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    fireEvent.click(within(screen.getByRole("tabpanel", { name: "微信公众号" })).getByText("在线原文文章").closest("button")!);
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "true");

    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));

    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledOnce());
    expect(screen.getByRole("region", {
      hidden: true,
      name: "微信公众号文章阅读器",
    })).toBeInTheDocument();
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "false");

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    expect(screen.getByRole("region", { name: "微信公众号文章阅读器" })).toBeVisible();
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "true");
  });

  it("finishes the retained QCC login lease before making its surface inactive on tab switch", async () => {
    const selectedChannel = binding();
    selectedChannel.followedCompanies.state.loginStatus = "loggedOut";
    const finish = deferred<{ status: "loggedOut" }>();
    selectedChannel.followedCompanies.actions.finishLogin = vi.fn(() => finish.promise);
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    fireEvent.click(await screen.findByRole("button", { name: "登录企查查" }));
    await waitFor(() => expect(qccSurfaceActive).toHaveBeenCalledWith(true));
    qccSurfaceActive.mockClear();

    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.finishLogin,
    ).toHaveBeenCalledOnce());
    expect(qccSurfaceActive).not.toHaveBeenCalledWith(false);
    await act(async () => finish.reject(new Error("finish failed")));
    await waitFor(() => expect(qccSurfaceActive).toHaveBeenCalledWith(false));
  });

  it("keeps a newly opened QCC lease in StrictMode until an explicit close", async () => {
    const selectedChannel = binding();
    const finishLogin = vi.fn(async () => ({ status: "loggedOut" as const }));
    selectedChannel.followedCompanies.actions.finishLogin = finishLogin;
    render(
      <StrictMode>
        <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    fireEvent.click(await screen.findByRole("button", { name: "登录企查查" }));
    const surface = await screen.findByLabelText("企查查登录页面");
    await act(async () => undefined);

    expect(finishLogin).not.toHaveBeenCalled();
    expect(surface).toHaveAttribute("data-active", "true");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    await waitFor(() => expect(finishLogin).toHaveBeenCalledOnce());
    await waitFor(() => expect(qccSurfaceActive).toHaveBeenCalledWith(false));
    expect(finishLogin).toHaveBeenCalledOnce();
  });

  it("finishes an already-open QCC login lease when the selected channel unmounts", async () => {
    const selectedChannel = binding();
    const finishLogin = vi.fn(async () => ({ status: "loggedOut" as const }));
    selectedChannel.followedCompanies.actions.finishLogin = finishLogin;
    const view = render(
      <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    fireEvent.click(await screen.findByRole("button", { name: "登录企查查" }));
    await waitFor(() => expect(qccSurfaceActive).toHaveBeenCalledWith(true));

    view.unmount();

    await waitFor(() => expect(finishLogin).toHaveBeenCalledOnce());
    expect(screen.queryByLabelText("企查查登录页面")).not.toBeInTheDocument();
  });

  it("finishes a QCC lease acquired after a pending prepare outlives the feature", async () => {
    const selectedChannel = binding();
    const prepare = deferred<{ status: "loggedOut" }>();
    const finishLogin = vi.fn(async () => ({ status: "loggedOut" as const }));
    selectedChannel.followedCompanies.actions.prepareLogin = vi.fn(() => prepare.promise);
    selectedChannel.followedCompanies.actions.finishLogin = finishLogin;
    const view = render(
      <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    fireEvent.click(await screen.findByRole("button", { name: "登录企查查" }));

    view.unmount();
    expect(finishLogin).not.toHaveBeenCalled();
    await act(async () => prepare.resolve({ status: "loggedOut" }));

    await waitFor(() => expect(finishLogin).toHaveBeenCalledOnce());
    expect(qccSurfaceActive).not.toHaveBeenCalledWith(true);
  });

  it("does not finish when a pending prepare rejects after the feature unmounts", async () => {
    const selectedChannel = binding();
    const prepare = deferred<{ status: "loggedOut" }>();
    const finishLogin = vi.fn(async () => ({ status: "loggedOut" as const }));
    selectedChannel.followedCompanies.actions.prepareLogin = vi.fn(() => prepare.promise);
    selectedChannel.followedCompanies.actions.finishLogin = finishLogin;
    const view = render(
      <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    fireEvent.click(await screen.findByRole("button", { name: "登录企查查" }));

    view.unmount();
    await act(async () => prepare.reject(new Error("prepare failed")));

    expect(finishLogin).not.toHaveBeenCalled();
  });

  it("places the shell leading control inside the channel titlebar", () => {
    const selectedChannel = binding();
    render(
      <SelectedChannelFeature initialTab="wechat"
        binding={selectedChannel}
        conversation={conversation()}
        titlebarLeading={<button type="button">展开侧栏</button>}
      />,
    );

    expect(
      within(screen.getByRole("banner", { name: "首页导航" }))
        .getByRole("button", { name: "展开侧栏" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "返回上一页" })).not.toBeInTheDocument();
  });

  it("replaces the list with an embedded reader and restores list state", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.state.filters = { downloadState: "downloaded" };
    selectedChannel.wechat.state.articles = [{
      articleId: "article-1",
      accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/article-1",
      title: "嵌入阅读文章",
      summary: "用于列表展示的一句话摘要",
      publishedAtMs: 1,
      discoveredAtMs: 1,
      parseStatus: "ready",
      parseError: null,
      downloadState: "downloaded",
    }];
    render(<SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />);
    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));

    const scroller = screen.getByTestId("wechat-list-scroller");
    scroller.scrollTop = 420;
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("button", { name: /嵌入阅读文章/ }));

    expect(screen.getByRole("region", { name: "微信公众号文章阅读器" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "公众号文章" })).toBeNull();
    expect(screen.getByRole("banner", { name: "首页导航" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "返回文章列表" }));
    expect(screen.getByRole("region", { name: "公众号文章" })).toBeVisible();
    expect(screen.getByTestId("wechat-list-scroller").scrollTop).toBe(420);
    expect(screen.getByRole("combobox", { name: "按下载状态筛选" }))
      .toHaveTextContent("已下载");
  });

  it("remounts account-local channel pages when authority changes", async () => {
    const selectedChannel = binding();
    selectedChannel.wechat.state.articles = [{
      articleId: "wechat-authority",
      accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/authority",
      title: "微信账号文章",
      summary: null,
      publishedAtMs: 1,
      discoveredAtMs: 1,
      parseStatus: "ready",
      parseError: null,
      downloadState: "notDownloaded",
    }];
    selectedChannel.rss.state.articles = [{
      articleId: "rss-authority",
      sourceId: "source-1",
      sourceName: "行业来源",
      category: "产业",
      originalUrl: "https://news.example/authority",
      title: "行业账号文章",
      author: "作者",
      publishedAtMs: 1,
      firstSeenAtMs: 1,
    }];
    selectedChannel.followedCompanies.state.events = [{
      eventId: "event-authority",
      runId: "run-1",
      unifiedSocialCreditCode: "credit-1",
      module: "shareholders",
      severity: "attention",
      changeKind: "changed",
      rowId: "row-1",
      fieldKey: "ratio",
      fieldLabel: "持股比例",
      before: "10%",
      after: "20%",
      discoveredAtMs: 1,
    }];
    const view = render(
      <SelectedChannelFeature initialTab="wechat" binding={selectedChannel} conversation={conversation()} />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "微信公众号" }));
    screen.getByTestId("wechat-list-scroller").scrollTop = 420;
    fireEvent.click(screen.getByRole("button", { name: "打开文章：微信账号文章" }));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    screen.getByTestId("rss-list-scroller").scrollTop = 360;
    fireEvent.click(screen.getByRole("button", { name: "行业账号文章，行业来源" }));
    fireEvent.click(screen.getByRole("tab", { name: "关注企业" }));
    const eventToggle = screen.getByRole("button", { name: /股东信息 run-1 变化事件/ });
    fireEvent.click(eventToggle);

    expect(eventToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", {
      hidden: true,
      name: "微信公众号文章阅读器",
    })).toBeInTheDocument();
    expect(screen.getByRole("region", {
      hidden: true,
      name: "行业信息文章阅读器",
    })).toBeInTheDocument();

    view.rerender(
      <SelectedChannelFeature initialTab="wechat"
        binding={{ ...selectedChannel, authorityKey: "service-1:2:active:account-2" }}
        conversation={conversation()}
      />,
    );

    expect(screen.queryByRole("region", {
      hidden: true,
      name: "微信公众号文章阅读器",
    })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", {
      hidden: true,
      name: "行业信息文章阅读器",
    })).not.toBeInTheDocument();
    expect(screen.getByTestId("wechat-list-scroller").scrollTop).toBe(0);
    expect(screen.getByTestId("rss-list-scroller").scrollTop).toBe(0);
    expect(screen.getByRole("button", { name: /股东信息 run-1 变化事件/ }))
      .toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(
      selectedChannel.followedCompanies.actions.load,
    ).toHaveBeenCalledTimes(2));
  });
});

function failure(code: string): AppFailure {
  return {
    status: 503,
    code,
    message: `${code} message`,
    action: `Retry ${code}.`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      rawAction: null,
    },
  };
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

describe("account-billed feed actions", () => {
  it.each(["继续研究", "生成速读"])("%s explicitly selects Flash and enters the conversation without calling shared reading", async action => {
    const api = binding(), current = conversation(), event = sampleEvent();
    current.models = [{ modelId: "deepseek/deepseek-flash", modelProvider: "catalyst", providerId: "deepseek", displayName: "Flash", providerDisplayName: "DeepSeek", defaultReasoningEffort: "high" }];
    current.selectedModelId = "openai/gpt-5.6-sol";
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => ({ revision:1, status:"ready", failure:null, sourceWarnings:[], updatedAtMs:1, events:[event], flash:{items:[],updatedAtMs:1,failure:null} }));
    api.home.actions.feedReading = vi.fn();
    const start = vi.fn(async (_input: import("../conversation/binding").ConversationSendInput) => {});
    render(<SelectedChannelFeature binding={api} conversation={current} onStartConversation={start} />);
    fireEvent.click(await screen.findByRole("button", {name:event.title}));
    expect(api.home.actions.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name:action}));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledExactlyOnceWith({
      modelId:"deepseek/deepseek-flash", reasoningEffort:"high", permissionMode:"fullAccess", skills:[], attachments:[],
      prompt:expect.stringContaining("https://example.org/industry"),
    });
    expect(api.home.actions.start).not.toHaveBeenCalled();
    expect(api.home.actions.feedReading).not.toHaveBeenCalled();
    if (action === "生成速读") expect(start.mock.calls[0][0].prompt).not.toContain("https://example.org/research");
  });
  it("keeps a failed start visible and prevents duplicate paid requests", async () => {
    const api=binding(), current=conversation(), event=sampleEvent();
    current.models=[{modelId:"deepseek/deepseek-flash",modelProvider:"catalyst",providerId:"deepseek",displayName:"Flash",providerDisplayName:"DeepSeek"}];
    api.home.actions.readFeed=vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async()=>({revision:1,status:"ready",failure:null,sourceWarnings:[],updatedAtMs:1,events:[event],flash:{items:[],updatedAtMs:1,failure:null}}));
    let reject!: (error: Error) => void;
    const start=vi.fn<NonNullable<import("./SelectedChannelFeature").SelectedChannelFeatureProps["onStartConversation"]>>(()=>new Promise((_resolve, r)=>{reject=r;}));
    render(<SelectedChannelFeature binding={api} conversation={current} onStartConversation={start}/>);
    fireEvent.click(await screen.findByRole("button",{name:event.title}));
    fireEvent.click(screen.getByRole("button",{name:"继续研究"}));
    expect(screen.getByRole("button",{name:"正在打开对话…"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button",{name:"正在打开对话…"}));
    expect(start).toHaveBeenCalledOnce();
    expect(api.home.actions.start).not.toHaveBeenCalled();
    await act(async()=>reject(new Error("offline")));
    expect(screen.getByRole("button",{name:"继续研究"})).toBeEnabled();
    expect(screen.getByRole("region",{name:"事件详情"})).toBeVisible();
    expect(screen.getByText("部分内容暂时不可用，已保留其他来源")).toBeVisible();
  });
});

describe("home feed card actions", () => {
  type Feed = import("../../local-backend/selected-channel/home/feed").HomeFeedResource;
  const first = sampleEvent();
  const second = { ...sampleEvent(), id: "second-event", title: "第二个事件", analysis: null, sources: sampleEvent().sources.map(source => ({ ...source, id: `second-${source.id}` })) };
  const feed = (savedCollections: Feed["savedCollections"] = []): Feed => ({ revision: 1, status: "ready", failure: null, sourceWarnings: [], updatedAtMs: 1, events: [first, second], savedCollections, flash: { items: [], updatedAtMs: 1, failure: null } });

  it("shows progress only on the card being saved", async () => {
    const api = binding();
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => feed());
    const save = deferred<Feed>();
    api.home.actions.feedbackFeed = vi.fn<NonNullable<typeof api.home.actions.feedbackFeed>>(() => save.promise);
    render(<SelectedChannelFeature binding={api} conversation={conversation()} />);
    fireEvent.click(await screen.findByRole("button", { name: `收藏：${first.title}` }));
    expect(screen.getByRole("button", { name: `正在收藏：${first.title}` })).toBeDisabled();
    expect(screen.getByRole("button", { name: `收藏：${second.title}` })).toBeEnabled();
    await act(async () => save.resolve(feed([{ event: first, savedAt: 2 }])));
    expect(screen.getByRole("button", { name: `取消收藏：${first.title}` })).toHaveAttribute("aria-pressed", "true");
  });

  it("adds every report of an event to Readlist from its card", async () => {
    const api = binding(), current = conversation();
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => feed());
    const saved = vi.fn<(source: TransferSourceRef, favorite: boolean) => void>();
    function Harness() {
      const [items, setItems] = useState<TransferStationItem[]>([]);
      const library: TransferStationBinding = {
        state: { ...initialTransferStationState(), loadStatus: "ready", items },
        actions: {
          add: vi.fn(), remove: vi.fn(), clear: vi.fn(), dismissFailure: vi.fn(), retry: vi.fn(), resolve: vi.fn(), changeLibrary: vi.fn(),
          saveLibrary: async (source, favorite) => {
            saved(source, favorite);
            setItems(old => [...old, { id: sourceKey(source), sourceKind: source.kind, sourceKey: sourceKey(source), title: "报道", createdAt: 1, updatedAt: 1, status: "preparing", error: null, inReadlist: true, favoritedAt: null }]);
          },
        },
      };
      return <LibraryProvider binding={library} onOpenLibrary={vi.fn()} renderFilePreview={() => null}><SelectedChannelFeature binding={api} conversation={current} /></LibraryProvider>;
    }
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: `加入 Readlist：${first.title}` }));
    await waitFor(() => expect(screen.getByRole("button", { name: `已加入 Readlist：${first.title}` })).toBeDisabled());
    expect(saved.mock.calls).toEqual([
      [{ kind: "rss", articleId: "sample-1", canonicalUrl: "https://example.org/industry" }, false],
      [{ kind: "wechat", articleId: "sample-2", canonicalUrl: "https://example.org/research" }, false],
    ]);
    expect(screen.getByRole("button", { name: `加入 Readlist：${second.title}` })).toBeEnabled();
  });

  it("leaves cloud-only reports out of Readlist because no local article backs them", async () => {
    const api = binding(), current = conversation();
    const mixed = { ...first, sources: first.sources.map(source => source.kind === "wechat" ? { ...source, id: "shared-public-2" } : source) };
    const cloudOnly = { ...second, sources: second.sources.map(source => ({ ...source, id: `shared-${source.id}` })) };
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => ({ ...feed(), events: [mixed, cloudOnly] }));
    const saved = vi.fn<(source: TransferSourceRef, favorite: boolean) => void>();
    const library: TransferStationBinding = {
      state: { ...initialTransferStationState(), loadStatus: "ready", items: [] },
      actions: {
        add: vi.fn(), remove: vi.fn(), clear: vi.fn(), dismissFailure: vi.fn(), retry: vi.fn(), resolve: vi.fn(), changeLibrary: vi.fn(),
        saveLibrary: async (source, favorite) => { saved(source, favorite); },
      },
    };
    render(<LibraryProvider binding={library} onOpenLibrary={vi.fn()} renderFilePreview={() => null}><SelectedChannelFeature binding={api} conversation={current} /></LibraryProvider>);
    fireEvent.click(await screen.findByRole("button", { name: `加入 Readlist：${first.title}` }));
    await waitFor(() => expect(screen.getByRole("button", { name: `加入 Readlist：${first.title}` })).toBeEnabled());
    expect(saved.mock.calls).toEqual([[{ kind: "rss", articleId: "sample-1", canonicalUrl: "https://example.org/industry" }, false]]);
    expect(screen.queryByRole("button", { name: `加入 Readlist：${second.title}` })).not.toBeInTheDocument();
  });

  it("shows a failed Readlist add instead of a check and retries only what can be retried", async () => {
    const api = binding(), current = conversation();
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => feed());
    const failed = (articleId: string, kind: "rss" | "wechat", retryable: boolean): TransferStationItem => {
      const ref: TransferSourceRef = { kind, articleId, canonicalUrl: kind === "rss" ? "https://example.org/industry" : "https://example.org/research" };
      return { id: `item-${articleId}`, sourceKind: kind, sourceKey: sourceKey(ref), title: "RSS 文章", createdAt: 1, updatedAt: 1, status: "failed", error: { code: retryable ? "source_unavailable" : "source_missing", message: "失败", retryable }, inReadlist: true, favoritedAt: null };
    };
    const retry = vi.fn(), saveLibrary = vi.fn();
    const library: TransferStationBinding = {
      state: { ...initialTransferStationState(), loadStatus: "ready", items: [failed("sample-1", "rss", true), failed("sample-2", "wechat", false), failed("second-sample-1", "rss", false), failed("second-sample-2", "wechat", false)] },
      actions: { add: vi.fn(), remove: vi.fn(), clear: vi.fn(), dismissFailure: vi.fn(), retry, resolve: vi.fn(), changeLibrary: vi.fn(), saveLibrary },
    };
    render(<LibraryProvider binding={library} onOpenLibrary={vi.fn()} renderFilePreview={() => null}><SelectedChannelFeature binding={api} conversation={current} /></LibraryProvider>);
    expect(await screen.findByRole("button", { name: `Readlist 加入失败：${second.title}` })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: `Readlist 加入失败：${first.title}` }));
    await waitFor(() => expect(retry).toHaveBeenCalledWith("item-sample-1"));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(saveLibrary).not.toHaveBeenCalled();
  });

  it("queues Readlist adds from different cards so library snapshots never cross", async () => {
    const api = binding(), current = conversation();
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => feed());
    const pending: Array<ReturnType<typeof deferred<void>>> = [];
    const library: TransferStationBinding = {
      state: { ...initialTransferStationState(), loadStatus: "ready", items: [] },
      actions: {
        add: vi.fn(), remove: vi.fn(), clear: vi.fn(), dismissFailure: vi.fn(), retry: vi.fn(), resolve: vi.fn(), changeLibrary: vi.fn(),
        saveLibrary: () => { const next = deferred<void>(); pending.push(next); return next.promise; },
      },
    };
    render(<LibraryProvider binding={library} onOpenLibrary={vi.fn()} renderFilePreview={() => null}><SelectedChannelFeature binding={api} conversation={current} /></LibraryProvider>);
    fireEvent.click(await screen.findByRole("button", { name: `加入 Readlist：${first.title}` }));
    fireEvent.click(screen.getByRole("button", { name: `加入 Readlist：${second.title}` }));
    expect(screen.getByRole("button", { name: `正在加入 Readlist：${second.title}` })).toBeDisabled();
    for (let index = 0; index < 4; index += 1) {
      await waitFor(() => expect(pending).toHaveLength(index + 1));
      await act(async () => { await Promise.resolve(); });
      expect(pending).toHaveLength(index + 1);
      await act(async () => pending[index].resolve());
    }
  });

  it("floats save feedback that clears itself after five seconds or on close", async () => {
    const api = binding();
    api.home.actions.readFeed = vi.fn<NonNullable<typeof api.home.actions.readFeed>>(async () => feed());
    api.home.actions.feedbackFeed = vi.fn<NonNullable<typeof api.home.actions.feedbackFeed>>(async (_id, kind) => feed(kind === "save" ? [{ event: first, savedAt: 2 }] : []));
    render(<SelectedChannelFeature binding={api} conversation={conversation()} />);
    fireEvent.click(await screen.findByRole("button", { name: `收藏：${first.title}` }));
    await screen.findByText(/已收藏整个事件集合/);
    fireEvent.click(screen.getByRole("button", { name: "关闭首页反馈" }));
    expect(screen.queryByText(/已收藏整个事件集合/)).not.toBeInTheDocument();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: `取消收藏：${first.title}` }));
      });
      await screen.findByText("已取消收藏集合");
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.queryByText("已取消收藏集合")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
