import { afterEach, describe, expect, it, vi } from "vitest";

import type { AccountSnapshot } from "../../../local-backend/contracts";
import type {
  WechatArticleResource,
  WechatCatalogResource,
  WechatClient,
  WechatSubscribeRequest,
  WechatSubscriptionOperationResource,
  WechatSubscriptionNotificationResource,
} from "../../../local-backend/selected-channel/wechat";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { WechatChannelController } from "./controller";
import { createWorkbenchStore } from "../../workbench-store";

afterEach(() => {
  vi.restoreAllMocks();
});

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
};

const catalog: WechatCatalogResource = {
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
};

const firstArticle: WechatArticleResource = {
  articleId: "article-1",
  accountId: "account-1",
  originalUrl: "https://mp.weixin.qq.com/s/article-1",
  title: "第一篇",
  summary: null,
  publishedAtMs: 2,
  discoveredAtMs: 2,
  parseStatus: "ready",
  parseError: null,
  downloadState: "notDownloaded",
};

const secondArticle: WechatArticleResource = {
  ...firstArticle,
  articleId: "article-2",
  originalUrl: "https://mp.weixin.qq.com/s/article-2",
  title: "第二篇",
  publishedAtMs: 1,
  discoveredAtMs: 1,
};

const queuedOperation: WechatSubscriptionOperationResource = {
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

const successNotification: WechatSubscriptionNotificationResource = {
  notificationId: "wxn_abcdefghijklmnop",
  operationId: queuedOperation.operationId,
  eventType: "subscription_succeeded",
  title: "关注成功",
  message: "测试公众号已加入订阅",
  source: {
    sourceId: "wxs_abcdefghijklmnop",
    displayName: "测试公众号",
    state: "active",
  },
  error: null,
  createdAtMs: 2,
  seenAtMs: null,
};

const hubMembership = {
  source: successNotification.source!,
  origin: "userLink" as const,
  createdAtMs: 1,
};

function selectedChannelClient(
  overrides: Partial<WechatClient> = {},
): WechatClient {
  return {
    listWechatSubscriptionOperations: vi.fn(async () => ({ data: [] })),
    readWechatHubMemberships: vi.fn(async () => ({ data: [], quota: { used: 0, limit: 20 } })),
    readWechatSubscriptionQuota: vi.fn(async () => ({ used: 0, limit: 20 })),
    listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [] })),
    readWechatCatalog: vi.fn(async () => catalog),
    listWechatArticles: vi.fn(async () => ({
      data: [firstArticle],
      nextOffset: 1,
    })),
    readWechatArticleRefreshStatus: vi.fn(async () => ({
      status: "idle",
      phase: null,
      completed: 0,
      total: 0,
      summary: null,
      errorCode: null,
    })),
    ...overrides,
  } as WechatClient;
}

function activeStore() {
  const store = createWorkbenchStore();
  store.setState({
    account: active,
    rootState: "ready",
    serviceInstanceId: "service-1",
  });
  return store;
}

describe("WechatChannelController", () => {
  it("loads self-subscription state for every active production account", async () => {
    const client = selectedChannelClient();
    const store = activeStore();
    const controller = new WechatChannelController(client, store);

    await controller.load();

    expect(client.listWechatSubscriptionOperations).toHaveBeenCalledOnce();
    expect(client.readWechatHubMemberships).toHaveBeenCalledOnce();
    expect(client.listWechatSubscriptionNotifications).toHaveBeenCalledOnce();
    expect(store.getState().selectedChannel.wechat.selfSubscriptionEnabled).toBe(true);
  });

  it("loads and removes only the current account's personal subscriptions", async () => {
    const unsubscribe = vi.fn(async () => ({ data: [], quota: { used: 0, limit: 20 } }));
    const client = selectedChannelClient({
      readWechatHubMemberships: vi.fn(async () => ({
        data: [hubMembership],
        quota: { used: 1, limit: 20 },
      })),
      unsubscribeWechatHubSource: unsubscribe,
    });
    const store = activeStore();
    const controller = new WechatChannelController(client, store, () => "unsubscribe-request");

    await controller.load();
    expect(store.getState().selectedChannel.wechat.hubMemberships).toEqual([hubMembership]);
    expect(store.getState().selectedChannel.wechat.subscriptionQuota).toEqual({ used: 1, limit: 20 });

    await controller.unsubscribeHubSource(hubMembership.source.sourceId);
    expect(unsubscribe).toHaveBeenCalledWith(
      hubMembership.source.sourceId,
      "unsubscribe-request",
    );
    expect(store.getState().selectedChannel.wechat.hubMemberships).toEqual([]);
    expect(store.getState().selectedChannel.wechat.subscriptionQuota).toEqual({ used: 0, limit: 20 });
  });

  it("claims a durable receipt before toast and suppresses duplicate event replay", async () => {
    const store = activeStore();
    const claim = vi.fn()
      .mockImplementationOnce(async () => {
        expect(store.getState().selectedChannel.wechat.subscriptionNotifications)
          .toEqual([successNotification]);
        expect(store.getState().selectedChannel.wechat.subscriptionToast).toBeNull();
        return { notificationId: successNotification.notificationId, claimed: true };
      })
      .mockResolvedValueOnce({ notificationId: successNotification.notificationId, claimed: false });
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [successNotification] })),
      claimWechatSubscriptionToast: claim,
    }), store, () => "toast-request");

    await controller.load();
    expect(store.getState().selectedChannel.wechat.subscriptionToast)
      .toEqual(successNotification);
    controller.dismissSubscriptionToast();
    await controller.handleSubscriptionNotificationsUpdated();

    expect(claim).toHaveBeenCalledTimes(2);
    expect(store.getState().selectedChannel.wechat.subscriptionToast).toBeNull();
    expect(store.getState().selectedChannel.wechat.subscriptionNotifications)
      .toEqual([successNotification]);
  });

  it("skips an older claimed notification and claims the next unread notification", async () => {
    const older = { ...successNotification, notificationId: "wxn_older00000000001" };
    const newer = {
      ...successNotification,
      notificationId: "wxn_newer00000000001",
      createdAtMs: successNotification.createdAtMs + 1,
    };
    const claim = vi.fn()
      .mockResolvedValueOnce({ notificationId: older.notificationId, claimed: false })
      .mockResolvedValueOnce({ notificationId: newer.notificationId, claimed: true });
    const requestId = vi.fn()
      .mockReturnValueOnce("toast-request-1")
      .mockReturnValueOnce("toast-request-2");
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [older, newer] })),
      claimWechatSubscriptionToast: claim,
    }), store, requestId);

    await controller.handleSubscriptionNotificationsUpdated();

    expect(claim).toHaveBeenNthCalledWith(1, older.notificationId, "toast-request-1");
    expect(claim).toHaveBeenNthCalledWith(2, newer.notificationId, "toast-request-2");
    expect(store.getState().selectedChannel.wechat.subscriptionToast).toEqual(newer);
  });

  it("retries an ambiguous toast claim and reuses seen acknowledgement intent", async () => {
    const claim = vi.fn()
      .mockRejectedValueOnce(LocalApiError.network())
      .mockResolvedValueOnce({ notificationId: successNotification.notificationId, claimed: true });
    const seen = vi.fn()
      .mockRejectedValueOnce(LocalApiError.network())
      .mockResolvedValueOnce({ notificationId: successNotification.notificationId, seenAtMs: 3 });
    const requestId = vi.fn()
      .mockReturnValueOnce("toast-request-1")
      .mockReturnValueOnce("toast-request-2")
      .mockReturnValueOnce("seen-request")
      .mockReturnValueOnce("unused-request");
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [successNotification] })),
      claimWechatSubscriptionToast: claim,
      markWechatSubscriptionNotificationSeen: seen,
    }), store, requestId);

    await controller.handleSubscriptionNotificationsUpdated();
    expect(store.getState().selectedChannel.wechat.subscriptionToast).toBeNull();
    await controller.handleSubscriptionNotificationsUpdated();
    expect(store.getState().selectedChannel.wechat.subscriptionToast)
      .toEqual(successNotification);
    expect(claim.mock.calls.map(([, id]) => id)).toEqual([
      "toast-request-1",
      "toast-request-2",
    ]);

    await expect(controller.markSubscriptionNotificationSeen(successNotification.notificationId))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await controller.markSubscriptionNotificationSeen(successNotification.notificationId);
    expect(seen.mock.calls.map(([, id]) => id)).toEqual(["seen-request", "seen-request"]);
    expect(store.getState().selectedChannel.wechat.subscriptionNotifications[0].seenAtMs).toBe(3);
  });

  it("suppresses a claimed toast when the account changes during receipt persistence", async () => {
    const receipt = deferred<{ notificationId: string; claimed: boolean }>();
    const claim = vi.fn(() => receipt.promise);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [successNotification] })),
      claimWechatSubscriptionToast: claim,
    }), store, () => "toast-request");

    const hydration = controller.handleSubscriptionNotificationsUpdated();
    await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce());
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        capabilities: [],
        accountEpoch: 2,
        accountId: "account-b",
      },
      serviceInstanceId: "service-2",
    });
    controller.invalidate();
    receipt.resolve({ notificationId: successNotification.notificationId, claimed: true });
    await hydration;

    expect(store.getState().selectedChannel.wechat.subscriptionNotifications).toEqual([]);
    expect(store.getState().selectedChannel.wechat.subscriptionToast).toBeNull();
  });

  it("submits a bounded link, persists queued state, and reuses the request id after offline ambiguity", async () => {
    const offline = LocalApiError.network();
    const submit = vi.fn()
      .mockRejectedValueOnce(offline)
      .mockResolvedValueOnce(queuedOperation);
    const ids = vi.fn()
      .mockReturnValueOnce("request-first")
      .mockReturnValueOnce("request-second");
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      submitWechatArticleLink: submit,
    }), store, ids);

    await expect(controller.submitArticleLink("https://example.com/not-wechat"))
      .rejects.toMatchObject({ code: "invalid_wechat_article_link" });
    expect(submit).not.toHaveBeenCalled();
    await expect(controller.submitArticleLink("https://mp.weixin.qq.com/s/article-1"))
      .rejects.toBe(offline);
    await expect(controller.submitArticleLink("  https://mp.weixin.qq.com/s/article-1  "))
      .resolves.toEqual(queuedOperation);

    expect(submit).toHaveBeenNthCalledWith(1, {
      articleUrl: "https://mp.weixin.qq.com/s/article-1",
    }, "request-first");
    expect(submit).toHaveBeenNthCalledWith(2, {
      articleUrl: "https://mp.weixin.qq.com/s/article-1",
    }, "request-first");
    expect(ids).toHaveBeenCalledOnce();
    expect(store.getState().selectedChannel.wechat).toMatchObject({
      subscriptionOperations: [queuedOperation],
      subscriptionQuota: { used: 1, limit: 20 },
      subscriptionMutation: null,
      subscriptionMutationFailure: null,
    });
  });

  it("does not commit a subscription response after an account transition", async () => {
    const pending = deferred<WechatSubscriptionOperationResource>();
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      submitWechatArticleLink: vi.fn(() => pending.promise),
    }), store, () => "request-first");

    const submission = controller.submitArticleLink("https://mp.weixin.qq.com/s/article-1");
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        capabilities: [],
        accountEpoch: 2,
        accountId: "account-b",
      },
      serviceInstanceId: "service-2",
    });
    controller.invalidate();
    pending.resolve(queuedOperation);
    await submission;

    expect(store.getState().selectedChannel.wechat.subscriptionOperations).toEqual([]);
    expect(store.getState().selectedChannel.wechat.subscriptionMutation).toBeNull();
  });

  it("retains diagnostic-bearing failures in independent read and mutation lanes", async () => {
    const catalogFailure = diagnosticFailure("wechat_catalog_unavailable", "Catalog unavailable.");
    const membershipFailure = diagnosticFailure("wechat_subscribe_rejected", "Subscribe rejected.");
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatCatalog: vi.fn().mockRejectedValue(catalogFailure),
      subscribeWechatAccount: vi.fn().mockRejectedValue(membershipFailure),
    }), store);

    await expect(controller.load()).rejects.toBe(catalogFailure);
    expect(store.getState().selectedChannel.wechat.catalogFailure).toMatchObject({
      status: 503,
      code: "wechat_catalog_unavailable",
      diagnostic: { source: "local-core", rawCode: "raw_wechat_catalog_unavailable" },
    });

    await expect(controller.subscribe({ kind: "catalog", accountId: "account-1" }))
      .rejects.toBe(membershipFailure);
    expect(store.getState().selectedChannel.wechat.membershipFailures["account-1"])
      .toMatchObject({
        status: 503,
        code: "wechat_subscribe_rejected",
        diagnostic: { source: "local-core", rawCode: "raw_wechat_subscribe_rejected" },
      });
    expect(store.getState().selectedChannel.wechat.catalogFailure?.code)
      .toBe("wechat_catalog_unavailable");
  });

  it("presents selected_channel_unavailable while retaining local articles and allowing retry", async () => {
    const unavailable = diagnosticFailure(
      "selected_channel_unavailable",
      "Selected Channel unavailable.",
    );
    const listArticles = vi.fn()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce({ data: [firstArticle], nextOffset: null });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          articles: [firstArticle],
          articlesStatus: "ready",
        },
      },
    }));
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatArticles: listArticles,
    }), store);

    await expect(controller.reloadArticles()).rejects.toMatchObject({
      status: 503,
      code: "selected_channel_unavailable",
      message: "微信公众号功能暂时不可用。",
      action: "请重启 Cata 后重试。",
      retryable: true,
      diagnostic: unavailable.diagnostic,
    });

    expect(store.getState().selectedChannel.wechat).toMatchObject({
      articles: [firstArticle],
      articlesStatus: "error",
      articlesFailure: {
        status: 503,
        code: "selected_channel_unavailable",
        message: "微信公众号功能暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "raw_selected_channel_unavailable",
          rawMessage: "Selected Channel unavailable. Raw detail.",
          rawAction: "Inspect Local Backend health.",
        },
      },
    });

    await controller.reloadArticles();
    expect(store.getState().selectedChannel.wechat.articlesFailure).toBeNull();
    expect(listArticles).toHaveBeenCalledTimes(2);
  });

  it("presents unavailability from secondary reads and mutations without losing diagnostics", async () => {
    const unavailable = diagnosticFailure(
      "selected_channel_unavailable",
      "Selected Channel unavailable.",
    );
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      searchWechatAccounts: vi.fn().mockRejectedValue(unavailable),
      readWechatContent: vi.fn().mockRejectedValue(unavailable),
      readWechatAccountAvatar: vi.fn().mockRejectedValue(unavailable),
      readWechatSearchAvatar: vi.fn().mockRejectedValue(unavailable),
      subscribeWechatAccount: vi.fn().mockRejectedValue(unavailable),
    }), store);

    for (const request of [
      () => controller.searchAccounts("示例"),
      () => controller.loadContent("article-1"),
      () => controller.loadAccountAvatar("account-1"),
      () => controller.loadSearchAvatar("fakeid-1"),
      () => controller.subscribe({ kind: "catalog", accountId: "account-1" }),
    ]) {
      await expect(request()).rejects.toMatchObject({
        status: 503,
        code: "selected_channel_unavailable",
        message: "微信公众号功能暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: unavailable.diagnostic,
      });
    }
    expect(store.getState().selectedChannel.wechat.membershipFailures["account-1"])
      .toMatchObject({
        status: 503,
        code: "selected_channel_unavailable",
        message: "微信公众号功能暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: unavailable.diagnostic,
      });
  });

  it("loads catalog, articles, and refresh status as one selected-channel snapshot", async () => {
    const client = selectedChannelClient();
    const store = activeStore();
    const controller = new WechatChannelController(client, store, () => "request-1");

    await controller.load();

    expect(client.readWechatCatalog).toHaveBeenCalledOnce();
    expect(client.listWechatArticles).toHaveBeenCalledWith(
      { offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(client.readWechatArticleRefreshStatus).toHaveBeenCalledOnce();
    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalog,
      articles: [firstArticle],
      nextOffset: 1,
      catalogStatus: "ready",
      articlesStatus: "ready",
      catalogFailure: null,
      articlesFailure: null,
      refreshStatusFailure: null,
    });
  });

  it("does not commit a load after its account and service epoch is invalidated", async () => {
    const pending = deferred<WechatCatalogResource>();
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatCatalog: vi.fn(() => pending.promise),
    }), store);

    const load = controller.load();
    store.setState({
      account: { authenticated: false, access: "signedOut", capabilities: [] },
      serviceInstanceId: "service-2",
    });
    controller.invalidate();
    pending.resolve(catalog);
    await load;

    expect(store.getState().selectedChannel.wechat.catalog).toBeNull();
    expect(store.getState().selectedChannel.wechat.catalogStatus).not.toBe("ready");
  });

  it("replaces filtered articles and appends the next page without duplicates", async () => {
    const listWechatArticles = vi.fn()
      .mockResolvedValueOnce({ data: [firstArticle], nextOffset: 1 })
      .mockResolvedValueOnce({ data: [firstArticle, secondArticle], nextOffset: null });
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatArticles,
    }), store);

    await controller.setFilters({ accountId: "account-1", sort: "publishedOldest" });
    await controller.loadMore();

    expect(listWechatArticles.mock.calls.map(([query]) => query)).toEqual([
      { accountId: "account-1", sort: "publishedOldest", offset: 0, limit: 50 },
      { accountId: "account-1", sort: "publishedOldest", offset: 1, limit: 50 },
    ]);
    expect(listWechatArticles.mock.calls.every(([, signal]) => signal instanceof AbortSignal))
      .toBe(true);
    expect(store.getState().selectedChannel.wechat.articles).toEqual([firstArticle, secondArticle]);
    expect(store.getState().selectedChannel.wechat.nextOffset).toBeNull();
    expect(store.getState().selectedChannel.wechat.articlesCapped).toBe(false);
  });

  it("coalesces repeated load-more requests while the current page is pending", async () => {
    const nextPage = deferred<{ data: WechatArticleResource[]; nextOffset: null }>();
    const listWechatArticles = vi.fn()
      .mockResolvedValueOnce({ data: [firstArticle], nextOffset: 50 })
      .mockImplementationOnce(() => nextPage.promise);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatArticles,
    }), store);

    await controller.load();
    const first = controller.loadMore();
    const second = controller.loadMore();

    expect(second).toBe(first);
    expect(listWechatArticles).toHaveBeenCalledTimes(2);
    nextPage.resolve({ data: [secondArticle], nextOffset: null });
    await first;
    expect(store.getState().selectedChannel.wechat.articles).toEqual([firstArticle, secondArticle]);
  });

  it("retains at most five article pages and can reload the latest page", async () => {
    const listWechatArticles = vi.fn(async ({ offset }: { offset?: number }) => ({
      data: [{ ...firstArticle, articleId: `article-${offset ?? 0}` }],
      nextOffset: (offset ?? 0) + 50,
    }));
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({ listWechatArticles }), store);

    await controller.setFilters({});
    for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) await controller.loadMore();
    await controller.loadMore();

    expect(listWechatArticles).toHaveBeenCalledTimes(5);
    expect(store.getState().selectedChannel.wechat.nextOffset).toBeNull();
    expect(store.getState().selectedChannel.wechat.articles).toHaveLength(5);

    await controller.setFilters({ downloadState: "downloaded" });
    expect(listWechatArticles).toHaveBeenCalledTimes(6);
    expect(store.getState().selectedChannel.wechat.articles).toHaveLength(1);
    expect(store.getState().selectedChannel.wechat.articlesCapped).toBe(false);
  });

  it("rejects a non-progressing offset without changing retained pagination state", async () => {
    const listWechatArticles = vi.fn()
      .mockResolvedValueOnce({ data: [firstArticle], nextOffset: 50 })
      .mockResolvedValueOnce({ data: [secondArticle], nextOffset: 50 })
      .mockImplementation(async ({ offset = 0 }: { offset?: number }) => ({
        data: [{ ...secondArticle, articleId: `article-${offset}` }],
        nextOffset: offset + 50,
      }));
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatArticles,
    }), store);

    await controller.setFilters({});
    const before = store.getState().selectedChannel.wechat;
    await expect(controller.loadMore()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    const rejected = store.getState().selectedChannel.wechat;
    expect(rejected.articles).toBe(before.articles);
    expect(rejected.nextOffset).toBe(50);
    expect(rejected.articlesCapped).toBe(false);

    for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) await controller.loadMore();
    await controller.loadMore();
    expect(listWechatArticles).toHaveBeenCalledTimes(6);
    expect(store.getState().selectedChannel.wechat.articles).toHaveLength(5);
    expect(store.getState().selectedChannel.wechat).toMatchObject({
      nextOffset: null,
      articlesCapped: true,
    });
  });

  it("serializes each mutation lane while allowing independent lanes to proceed", async () => {
    const category = deferred<WechatCatalogResource>();
    const membership = deferred<WechatCatalogResource>();
    const article = deferred<WechatArticleResource>();
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      createWechatCategory: vi.fn(() => category.promise),
      subscribeWechatAccount: vi.fn(() => membership.promise),
      downloadWechatArticle: vi.fn(() => article.promise),
    }), store, (prefix) => `${prefix}-request`);

    const categoryMutation = controller.createCategory("分类一");
    await expect(controller.createCategory("分类二")).rejects.toMatchObject({
      code: "request_in_flight",
    });
    const membershipMutation = controller.subscribe({
      kind: "catalog",
      accountId: "account-1",
    });
    const articleMutation = controller.downloadArticle(firstArticle.articleId);

    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalogMutation: "category.create:分类一",
      membershipMutations: {
        "account-1": expect.stringContaining("account.subscribe:"),
      },
      articleMutations: {
        [firstArticle.articleId]: `article.download:${firstArticle.articleId}`,
      },
    });

    category.resolve(catalog);
    membership.resolve(catalog);
    article.resolve({ ...firstArticle, downloadState: "downloaded" });
    await Promise.all([categoryMutation, membershipMutation, articleMutation]);
    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalogMutation: null,
      membershipMutations: {},
      articleMutations: {},
    });
  });

  it("tracks separate membership mutations for different accounts", async () => {
    const first = deferred<WechatCatalogResource>();
    const second = deferred<WechatCatalogResource>();
    const subscribeWechatAccount = vi.fn((request: WechatSubscribeRequest) => {
      if (request.kind === "catalog" && request.accountId === "account-1") {
        return first.promise;
      }
      return second.promise;
    });
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      subscribeWechatAccount,
    }), store);

    const firstMutation = controller.subscribe({
      kind: "catalog",
      accountId: "account-1",
    });
    const secondMutation = controller.subscribe({
      kind: "catalog",
      accountId: "account-2",
    });
    void secondMutation.catch(() => undefined);

    expect(store.getState().selectedChannel.wechat.membershipMutations).toEqual({
      "account-1": expect.stringContaining("account.subscribe:"),
      "account-2": expect.stringContaining("account.subscribe:"),
    });

    first.resolve(catalog);
    await firstMutation;
    expect(store.getState().selectedChannel.wechat.membershipMutations).toEqual({
      "account-2": expect.stringContaining("account.subscribe:"),
    });
    second.resolve(catalog);
    await secondMutation;
    expect(store.getState().selectedChannel.wechat.membershipMutations).toEqual({});
  });

  it("updates all memberships through one membership-lane request", async () => {
    const setAllWechatSubscriptions = vi.fn(async () => catalog);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      setAllWechatSubscriptions,
    }), store, (prefix) => `${prefix}-request`);

    await controller.setAllSubscriptions({ subscribed: false, clearHistory: true });

    expect(setAllWechatSubscriptions).toHaveBeenCalledWith(
      { subscribed: false, clearHistory: true },
      "selected-channel-request",
    );
    expect(store.getState().selectedChannel.wechat.catalog).toEqual(catalog);
    expect(store.getState().selectedChannel.wechat.membershipMutations).toEqual({});
  });

  it("refreshes the loaded article window after an updated event without collapsing pagination", async () => {
    const loadedArticles = Array.from({ length: 100 }, (_, index) => ({
      ...firstArticle,
      articleId: `article-${index}`,
      originalUrl: `https://mp.weixin.qq.com/s/article-${index}`,
      title: `第 ${index} 篇`,
      publishedAtMs: 100 - index,
      discoveredAtMs: 100 - index,
    }));
    const listWechatArticles = vi.fn(async ({ offset = 0, limit = 50 }: {
      offset?: number;
      limit?: number;
    }) => ({
      data: loadedArticles.slice(offset, offset + limit),
      nextOffset: offset + limit < loadedArticles.length ? offset + limit : null,
    }));
    const client = selectedChannelClient({ listWechatArticles });
    const store = activeStore();
    const controller = new WechatChannelController(client, store);

    await controller.load();
    await controller.loadMore();
    await controller.handleWechatUpdated();

    expect(client.readWechatCatalog).toHaveBeenCalledTimes(2);
    expect(listWechatArticles.mock.calls.map(([query]) => query)).toEqual([
      { offset: 0, limit: 50 },
      { offset: 50, limit: 50 },
      { offset: 0, limit: 100 },
    ]);
    expect(store.getState().selectedChannel.wechat.articles).toHaveLength(100);
    expect(store.getState().selectedChannel.wechat.nextOffset).toBeNull();
    expect(client.readWechatArticleRefreshStatus).toHaveBeenCalledTimes(2);
  });

  it("shares avatar sources within one account session and clears them on invalidation", async () => {
    const readWechatAccountAvatar = vi.fn(async () => (
      new Blob(["account"], { type: "image/png" })
    ));
    const readWechatSearchAvatar = vi.fn(async () => (
      new Blob(["search"], { type: "image/png" })
    ));
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:catalyst/account")
      .mockReturnValueOnce("blob:catalyst/search");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatAccountAvatar,
      readWechatSearchAvatar,
    }), store);

    await expect(Promise.all([
      controller.loadAccountAvatar("account-1"),
      controller.loadAccountAvatar("account-1"),
    ])).resolves.toEqual(["blob:catalyst/account", "blob:catalyst/account"]);
    await expect(controller.loadSearchAvatar("fakeid-1"))
      .resolves.toBe("blob:catalyst/search");
    expect(readWechatAccountAvatar).toHaveBeenCalledOnce();
    expect(readWechatSearchAvatar).toHaveBeenCalledOnce();

    controller.invalidate();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:catalyst/account");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:catalyst/search");
  });

  it("starts a fresh avatar cache when the service instance changes", async () => {
    const readWechatAccountAvatar = vi.fn(async () => (
      new Blob(["account"], { type: "image/png" })
    ));
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:catalyst/first-service")
      .mockReturnValueOnce("blob:catalyst/second-service");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatAccountAvatar,
    }), store);

    await expect(controller.loadAccountAvatar("account-1"))
      .resolves.toBe("blob:catalyst/first-service");
    store.setState({ serviceInstanceId: "service-2" });
    await expect(controller.loadAccountAvatar("account-1"))
      .resolves.toBe("blob:catalyst/second-service");

    expect(readWechatAccountAvatar).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:catalyst/first-service");
  });

  it("aborts stale filters, preserves visible rows, and commits only the latest result", async () => {
    const first = deferred<{ data: WechatArticleResource[]; nextOffset: number | null }>();
    const second = deferred<{ data: WechatArticleResource[]; nextOffset: number | null }>();
    let firstSignal: AbortSignal | undefined;
    const listWechatArticles = vi.fn((
      _query: unknown,
      signal?: AbortSignal,
    ) => {
      if (listWechatArticles.mock.calls.length === 1) {
        firstSignal = signal;
        signal?.addEventListener("abort", () => {
          first.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return first.promise;
      }
      return second.promise;
    });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          articles: [firstArticle],
          articlesStatus: "ready",
        },
      },
    }));
    const controller = new WechatChannelController(selectedChannelClient({
      listWechatArticles,
    }), store);

    const stale = controller.setFilters({ sort: "publishedOldest" });
    void stale.catch(() => undefined);
    const latest = controller.setFilters({ sort: "discoveredNewest" });

    expect(firstSignal?.aborted).toBe(true);
    expect(store.getState().selectedChannel.wechat.articles).toEqual([firstArticle]);
    second.resolve({ data: [secondArticle], nextOffset: null });
    await latest;
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getState().selectedChannel.wechat.articles).toEqual([secondArticle]);
    expect(store.getState().selectedChannel.wechat.articlesFailure).toBeNull();
  });

  it("resets selected-channel state and invalidates pending responses", async () => {
    const pending = deferred<WechatCatalogResource>();
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          dataVersion: 7,
        },
      },
    }));
    const followedCompanies = store.getState().selectedChannel.followedCompanies;
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatCatalog: vi.fn(() => pending.promise),
    }), store);
    const load = controller.load();

    controller.reset();
    pending.resolve(catalog);
    await load;

    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalog: null,
      articles: [],
      catalogStatus: "idle",
      articlesStatus: "idle",
      catalogMutation: null,
      membershipMutations: {},
      articleMutations: {},
    });
    expect(store.getState().selectedChannel.followedCompanies).toBe(followedCompanies);
  });
});

function diagnosticFailure(code: string, message: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message,
    action: "Retry this exact operation.",
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${message} Raw detail.`,
      rawAction: "Inspect Local Backend health.",
    },
  });

  it("settles invalidated read and mutation owners without dropping failures", () => {
    const store = activeStore();
    const retainedFailure = {
      action: "Retry.",
      code: "wechat_membership_failed_once",
      diagnostic: null,
      message: "Membership failed.",
      retryable: true,
      status: 503,
    };
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          articlesStatus: "loading",
          catalogMutation: "category.create:test",
          membershipMutations: { "account-1": "subscribe" },
          membershipFailures: { "account-1": retainedFailure },
        },
      },
    }));

    new WechatChannelController(selectedChannelClient(), store).invalidate();

    const state = store.getState().selectedChannel.wechat;
    expect(state.articlesStatus).toBe("idle");
    expect(state.catalogMutation).toBeNull();
    expect(state.membershipMutations).toEqual({});
    expect(state.membershipFailures["account-1"]).toBe(retainedFailure);
  });

  it("commits catalog and refresh lanes when a newer filter owns articles", async () => {
    const pendingCatalog = deferred<WechatCatalogResource>();
    const staleArticles = deferred<{ data: WechatArticleResource[]; nextOffset: number | null }>();
    const latestArticles = deferred<{ data: WechatArticleResource[]; nextOffset: number | null }>();
    const listWechatArticles = vi.fn()
      .mockReturnValueOnce(staleArticles.promise)
      .mockReturnValueOnce(latestArticles.promise);
    const store = activeStore();
    const controller = new WechatChannelController(selectedChannelClient({
      readWechatCatalog: vi.fn(() => pendingCatalog.promise),
      listWechatArticles,
    }), store);

    const load = controller.load();
    const filtered = controller.setFilters({ sort: "publishedOldest" });
    latestArticles.resolve({ data: [secondArticle], nextOffset: null });
    await filtered;
    pendingCatalog.resolve(catalog);
    staleArticles.resolve({ data: [firstArticle], nextOffset: null });
    await load;

    const state = store.getState().selectedChannel.wechat;
    expect(state.catalog).toEqual(catalog);
    expect(state.catalogStatus).toBe("ready");
    expect(state.articles).toEqual([secondArticle]);
    expect(state.articlesStatus).toBe("ready");
  });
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
