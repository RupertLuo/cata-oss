import type { AccountSnapshot } from "../../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { validWechatArticleLink } from "../../../local-backend/selected-channel/wechat";
import type {
  WechatArticleFilters,
  WechatArticlePageResource,
  WechatArticleResource,
  WechatCatalogResource,
  WechatCategoryAssignmentRequest,
  WechatContentResource,
  WechatHubMembershipResource,
  WechatSearchResource,
  WechatSubscribeRequest,
  WechatSubscriptionRequest,
  WechatClient,
  WechatSubscriptionOperationResource,
  WechatSubscriptionNotificationResource,
} from "../../../local-backend/selected-channel/wechat";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createRequestId } from "../../../local-backend/request-id";
import type { WorkbenchStore } from "../../workbench-store";
import { WechatAvatarSessionCache } from "./avatar-session-cache";
import { initialWechatChannelState } from "./state";

type RequestIdFactory = (prefix: string) => string;
const ARTICLE_PAGE_SIZE = 50;
const MAX_ARTICLE_REQUEST_SIZE = 200;
const MAX_RETAINED_ARTICLE_PAGES = 5;

interface ReadEpoch {
  lifecycle: object;
  identity: string;
  serviceInstanceId: string;
}

export class WechatChannelController {
  readonly #client: WechatClient;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  readonly #pendingIds = new Map<string, string>();
  readonly #mutationOwners = new Map<string, object>();
  readonly #avatarCache = new WechatAvatarSessionCache();
  #catalogGeneration = 0;
  #articleGeneration = 0;
  #refreshGeneration = 0;
  #subscriptionGeneration = 0;
  #notificationGeneration = 0;
  #readLifecycle: object = {};
  #articleAbort: AbortController | null = null;
  #loadMorePromise: Promise<WechatArticlePageResource> | null = null;
  #retainedArticlePages = 0;
  #avatarScope: string | null = null;

  constructor(
    client: WechatClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.#client = client;
    this.#store = store;
    this.#requestId = requestId;
  }

  invalidate(): void {
    this.#readLifecycle = {};
    this.#catalogGeneration += 1;
    this.#articleGeneration += 1;
    this.#refreshGeneration += 1;
    this.#subscriptionGeneration += 1;
    this.#notificationGeneration += 1;
    this.#articleAbort?.abort();
    this.#articleAbort = null;
    this.#loadMorePromise = null;
    this.#mutationOwners.clear();
    this.#pendingIds.clear();
    this.#avatarCache.clear();
    this.#avatarScope = null;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          selfSubscriptionEnabled: false,
          catalogStatus: state.selectedChannel.wechat.catalogStatus === "loading"
            ? "idle"
            : state.selectedChannel.wechat.catalogStatus,
          articlesStatus: state.selectedChannel.wechat.articlesStatus === "loading"
            ? (state.selectedChannel.wechat.articles.length > 0 ? "ready" : "idle")
            : state.selectedChannel.wechat.articlesStatus,
          catalogMutation: null,
          membershipMutations: {},
          articleMutations: {},
          subscriptionMutation: null,
          subscriptionOperations: [],
          hubMemberships: [],
          subscriptionQuota: null,
          subscriptionsStatus: "idle",
          subscriptionsFailure: null,
          subscriptionMutationFailure: null,
          subscriptionNotifications: [],
          subscriptionToast: null,
          notificationMutations: {},
          notificationFailures: {},
        },
      },
    }));
  }

  reset(): void {
    this.invalidate();
    this.#retainedArticlePages = 0;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: initialWechatChannelState(),
      },
    }));
  }

  async load({ preserveArticleWindow = false }: { preserveArticleWindow?: boolean } = {}): Promise<void> {
    const before = this.#store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null) {
      this.reset();
      return;
    }
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const selfSubscriptionEnabled = true;
    const catalogGeneration = ++this.#catalogGeneration;
    const articleGeneration = ++this.#articleGeneration;
    const refreshGeneration = ++this.#refreshGeneration;
    const subscriptionGeneration = ++this.#subscriptionGeneration;
    const notificationGeneration = ++this.#notificationGeneration;
    const filters = before.selectedChannel.wechat.filters;
    const articleWindowSize = preserveArticleWindow
      ? Math.max(ARTICLE_PAGE_SIZE, before.selectedChannel.wechat.articles.length)
      : ARTICLE_PAGE_SIZE;
    const retainedPagesBefore = this.#retainedArticlePages;
    const articleAbort = this.#beginArticleRequest();
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          catalogStatus: "loading",
          articlesStatus: "loading",
          selfSubscriptionEnabled,
          subscriptionsStatus: selfSubscriptionEnabled ? "loading" : "idle",
          ...(!selfSubscriptionEnabled ? {
            subscriptionOperations: [],
            hubMemberships: [],
            subscriptionQuota: null,
            subscriptionsFailure: null,
            subscriptionMutationFailure: null,
            subscriptionNotifications: [],
            subscriptionToast: null,
            notificationFailures: {},
          } : {}),
        },
      },
    }));
    const [
      catalogResult,
      articlesResult,
      refreshStatusResult,
      operationsResult,
      membershipsResult,
      notificationsResult,
    ] = await Promise.allSettled([
      this.#client.readWechatCatalog(),
      this.#readArticleWindow(
        filters,
        articleWindowSize,
        articleAbort.signal,
      ),
      this.#client.readWechatArticleRefreshStatus(),
      selfSubscriptionEnabled
        ? this.#client.listWechatSubscriptionOperations()
        : Promise.resolve({ data: [] }),
      selfSubscriptionEnabled
        ? this.#client.readWechatHubMemberships()
        : Promise.resolve({ data: [], quota: { used: 0, limit: 20 } }),
      selfSubscriptionEnabled
        ? this.#client.listWechatSubscriptionNotifications()
        : Promise.resolve({ data: [] }),
    ]);
    try {
      const catalogCurrent = this.#readIsCurrent(
        "catalog",
        catalogGeneration,
        epoch,
      );
      const articlesCurrent = !articleAbort.signal.aborted && this.#readIsCurrent(
        "articles",
        articleGeneration,
        epoch,
      );
      const refreshCurrent = this.#readIsCurrent(
        "refresh",
        refreshGeneration,
        epoch,
      );
      const subscriptionsCurrent = this.#readIsCurrent(
        "subscriptions",
        subscriptionGeneration,
        epoch,
      );
      const notificationsCurrent = this.#readIsCurrent(
        "notifications",
        notificationGeneration,
        epoch,
      );
      if (
        !catalogCurrent
        && !articlesCurrent
        && !refreshCurrent
        && !subscriptionsCurrent
        && !notificationsCurrent
      ) return;
      this.#store.setState((state) => ({
        selectedChannel: {
          ...state.selectedChannel,
          wechat: {
            ...state.selectedChannel.wechat,
            ...(catalogCurrent && catalogResult.status === "fulfilled" ? {
              catalog: catalogResult.value,
              catalogStatus: "ready" as const,
              catalogFailure: null,
            } : catalogCurrent ? {
              catalogStatus: "error" as const,
              catalogFailure: wechatFailure(
                settledReason(catalogResult),
                "wechat_catalog_failed",
                "The WeChat catalog could not be loaded.",
                "Retry loading the WeChat catalog.",
              ),
            } : {}),
            ...(articlesCurrent && articlesResult.status === "fulfilled" ? {
              articles: articlesResult.value.data,
              nextOffset: cappedNextOffset(
                articlesResult.value.nextOffset,
                preserveArticleWindow
                  ? Math.max(1, Math.ceil(articlesResult.value.data.length / ARTICLE_PAGE_SIZE))
                  : 1,
              ),
              articlesCapped: preserveArticleWindow
                && retainedPagesBefore >= MAX_RETAINED_ARTICLE_PAGES
                && articlesResult.value.nextOffset !== null,
              articlesStatus: "ready" as const,
              articlesFailure: null,
            } : articlesCurrent ? {
              articlesStatus: "error" as const,
              articlesFailure: wechatFailure(
                settledReason(articlesResult),
                "wechat_articles_failed",
                "WeChat articles could not be loaded.",
                "Retry loading WeChat articles.",
              ),
            } : {}),
            ...(refreshCurrent && refreshStatusResult.status === "fulfilled" ? {
              refreshStatus: refreshStatusResult.value,
              refreshStatusFailure: null,
            } : refreshCurrent ? {
              refreshStatusFailure: wechatFailure(
                settledReason(refreshStatusResult),
                "wechat_refresh_status_failed",
                "WeChat refresh status could not be loaded.",
                "Retry loading WeChat refresh status.",
              ),
            } : {}),
            ...(selfSubscriptionEnabled && subscriptionsCurrent
              && operationsResult.status === "fulfilled"
              && membershipsResult.status === "fulfilled" ? {
                subscriptionOperations: operationsResult.value.data,
                hubMemberships: membershipsResult.value.data,
                subscriptionQuota: membershipsResult.value.quota,
                subscriptionsStatus: "ready" as const,
                subscriptionsFailure: null,
              } : selfSubscriptionEnabled && subscriptionsCurrent ? {
                subscriptionsStatus: "error" as const,
                subscriptionsFailure: wechatFailure(
                  operationsResult.status === "rejected"
                    ? operationsResult.reason
                    : settledReason(membershipsResult),
                  "wechat_subscriptions_failed",
                  "微信公众号自订阅状态无法加载。",
                  "请检查网络后重试。",
                ),
              } : {}),
            ...(selfSubscriptionEnabled && notificationsCurrent && notificationsResult.status === "fulfilled" ? {
              subscriptionNotifications: notificationsResult.value.data,
            } : {}),
          },
        },
      }));
      if (articlesCurrent && articlesResult.status === "fulfilled") {
        this.#retainedArticlePages = preserveArticleWindow
          ? Math.max(1, Math.ceil(articlesResult.value.data.length / ARTICLE_PAGE_SIZE))
          : 1;
      }
      const firstFailure = [
        catalogCurrent ? catalogResult : null,
        articlesCurrent ? articlesResult : null,
        refreshCurrent ? refreshStatusResult : null,
        selfSubscriptionEnabled && subscriptionsCurrent ? operationsResult : null,
        selfSubscriptionEnabled && subscriptionsCurrent ? membershipsResult : null,
        selfSubscriptionEnabled && notificationsCurrent ? notificationsResult : null,
      ].find((result) => result?.status === "rejected");
      if (selfSubscriptionEnabled && notificationsCurrent && notificationsResult.status === "fulfilled") {
        await this.#claimUnreadToast(notificationsResult.value.data, epoch);
      }
      if (firstFailure?.status === "rejected") {
        throw presentWechatError(firstFailure.reason);
      }
    } finally {
      if (this.#articleAbort === articleAbort) this.#articleAbort = null;
    }
  }

  async reloadArticles(
    filters = this.#store.getState().selectedChannel.wechat.filters,
    append = false,
  ): Promise<WechatArticlePageResource> {
    const before = this.#store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null) {
      throw selectedChannelUnavailable();
    }
    if (append && this.#retainedArticlePages >= MAX_RETAINED_ARTICLE_PAGES) {
      return { data: [], nextOffset: null };
    }
    const generation = ++this.#articleGeneration;
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const offset = append ? (before.selectedChannel.wechat.nextOffset ?? 0) : 0;
    const articleAbort = this.#beginArticleRequest();
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          filters,
          articlesStatus: "loading",
        },
      },
    }));
    try {
      const page = await this.#client.listWechatArticles(
        { ...filters, offset, limit: 50 },
        articleAbort.signal,
      );
      validatePageProgress(page.nextOffset, offset);
      if (this.#readIsCurrent("articles", generation, epoch)) {
        const retainedPages = append ? this.#retainedArticlePages + 1 : 1;
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              articles: append
                ? mergeWechatArticles(state.selectedChannel.wechat.articles, page.data)
                : page.data,
              nextOffset: cappedNextOffset(page.nextOffset, retainedPages),
              articlesCapped: retainedPages >= MAX_RETAINED_ARTICLE_PAGES
                && page.nextOffset !== null,
              articlesStatus: "ready",
              articlesFailure: null,
            },
          },
        }));
        this.#retainedArticlePages = retainedPages;
      }
      return page;
    } catch (error) {
      if (articleAbort.signal.aborted) throw presentWechatError(error);
      if (this.#readIsCurrent("articles", generation, epoch)) {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              articlesStatus: "error",
              articlesFailure: wechatFailure(
                error,
                "wechat_articles_failed",
                "WeChat articles could not be loaded.",
                "Retry loading WeChat articles.",
              ),
            },
          },
        }));
      }
      throw presentWechatError(error);
    } finally {
      if (this.#articleAbort === articleAbort) this.#articleAbort = null;
    }
  }

  async #readArticleWindow(
    filters: WechatArticleFilters,
    requestedSize: number,
    signal: AbortSignal,
  ): Promise<WechatArticlePageResource> {
    const targetSize = Math.max(ARTICLE_PAGE_SIZE, requestedSize);
    const data: WechatArticleResource[] = [];
    let offset = 0;
    let nextOffset: number | null = 0;
    let requested = 0;
    while (requested < targetSize && nextOffset !== null) {
      const limit = Math.min(MAX_ARTICLE_REQUEST_SIZE, targetSize - requested);
      const page = await this.#client.listWechatArticles({
        ...filters,
        offset,
        limit,
      }, signal);
      validatePageProgress(page.nextOffset, offset);
      data.push(...page.data);
      requested += limit;
      nextOffset = page.nextOffset;
      if (nextOffset !== null) offset = nextOffset;
    }
    return { data, nextOffset };
  }

  setFilters(filters: WechatArticleFilters): Promise<WechatArticlePageResource> {
    return this.reloadArticles(filters, false);
  }

  loadMore(): Promise<WechatArticlePageResource> {
    if (this.#loadMorePromise) return this.#loadMorePromise;
    const request = this.reloadArticles(
      this.#store.getState().selectedChannel.wechat.filters,
      true,
    );
    const tracked = request.finally(() => {
      if (this.#loadMorePromise === tracked) this.#loadMorePromise = null;
    });
    this.#loadMorePromise = tracked;
    return tracked;
  }

  searchAccounts(query: string): Promise<WechatSearchResource> {
    return presentWechatRequest(this.#client.searchWechatAccounts(query));
  }

  subscribe(request: WechatSubscribeRequest): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      `membership:${membershipKey(request)}`,
      `account.subscribe:${JSON.stringify(request)}`,
      (id) => this.#client.subscribeWechatAccount(request, id),
    );
  }

  submitArticleLink(articleUrl: string): Promise<WechatSubscriptionOperationResource> {
    if (!this.#selfSubscriptionEnabled()) {
      return Promise.reject(selfSubscriptionDisabled());
    }
    const normalized = articleUrl.trim();
    if (!validWechatArticleLink(normalized)) {
      return Promise.reject(new LocalApiError(400, {
        code: "invalid_wechat_article_link",
        message: "请粘贴有效的微信公众号文章链接。",
        action: "链接应以 https://mp.weixin.qq.com/s/ 开头。",
      }));
    }
    return this.#mutation(
      "subscription:article-link",
      `hub.subscription.article-link:${normalized}`,
      (id) => this.#client.submitWechatArticleLink({ articleUrl: normalized }, id),
      (operation) => {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              subscriptionOperations: upsertSubscriptionOperation(
                state.selectedChannel.wechat.subscriptionOperations,
                operation,
              ),
              hubMemberships: operation.state === "active" && operation.source
                ? upsertHubMembership(
                  state.selectedChannel.wechat.hubMemberships,
                  {
                    source: operation.source,
                    origin: "userLink",
                    createdAtMs: operation.createdAtMs,
                  },
                )
                : state.selectedChannel.wechat.hubMemberships,
              subscriptionQuota: operation.quota,
              subscriptionsStatus: "ready",
            },
          },
        }));
      },
    );
  }

  unsubscribeHubSource(sourceId: string): Promise<void> {
    if (!this.#selfSubscriptionEnabled()) return Promise.reject(selfSubscriptionDisabled());
    return this.#mutation(
      `subscription:membership:${sourceId}`,
      `hub.subscription.unsubscribe:${sourceId}`,
      (id) => this.#client.unsubscribeWechatHubSource(sourceId, id),
      (memberships) => {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              hubMemberships: memberships.data,
              subscriptionQuota: memberships.quota,
              subscriptionsStatus: "ready",
            },
          },
        }));
      },
    ).then(() => undefined);
  }

  setSubscription(
    accountId: string,
    request: WechatSubscriptionRequest,
  ): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      `membership:${accountId}`,
      `account.subscription:${accountId}:${JSON.stringify(request)}`,
      (id) => this.#client.setWechatSubscription(accountId, request, id),
    );
  }

  setAllSubscriptions(
    request: WechatSubscriptionRequest,
  ): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      "membership:all",
      `accounts.subscription:${JSON.stringify(request)}`,
      (id) => this.#client.setAllWechatSubscriptions(request, id),
    );
  }

  assignCategory(
    accountId: string,
    request: WechatCategoryAssignmentRequest,
  ): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      "catalog",
      `account.category:${accountId}:${JSON.stringify(request)}`,
      (id) => this.#client.assignWechatCategory(accountId, request, id),
    );
  }

  createCategory(displayName: string): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      "catalog",
      `category.create:${displayName}`,
      (id) => this.#client.createWechatCategory({ displayName }, id),
    );
  }

  updateCategory(categoryId: string, displayName: string): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      "catalog",
      `category.update:${categoryId}:${displayName}`,
      (id) => this.#client.updateWechatCategory(categoryId, { displayName }, id),
    );
  }

  deleteCategory(categoryId: string): Promise<WechatCatalogResource> {
    return this.#catalogMutation("catalog", `category.delete:${categoryId}`, (id) =>
      this.#client.deleteWechatCategory(categoryId, id));
  }

  reorderCategories(categoryIds: string[]): Promise<WechatCatalogResource> {
    return this.#catalogMutation(
      "catalog",
      `category.reorder:${JSON.stringify(categoryIds)}`,
      (id) => this.#client.reorderWechatCategories({ categoryIds }, id),
    );
  }

  downloadArticle(articleId: string): Promise<WechatArticleResource> {
    return this.#articleMutation(articleId, `article.download:${articleId}`, (id) =>
      this.#client.downloadWechatArticle(articleId, id));
  }

  loadContent(articleId: string): Promise<WechatContentResource> {
    return presentWechatRequest(this.#client.readWechatContent(articleId));
  }

  loadAccountAvatar(accountId: string): Promise<string> {
    this.#ensureAvatarScope();
    return this.#avatarCache.load(
      `account:${accountId}`,
      () => presentWechatRequest(this.#client.readWechatAccountAvatar(accountId)),
    );
  }

  loadSearchAvatar(fakeid: string): Promise<string> {
    this.#ensureAvatarScope();
    return this.#avatarCache.load(
      `search:${fakeid}`,
      () => presentWechatRequest(this.#client.readWechatSearchAvatar(fakeid)),
    );
  }

  async handleWechatUpdated(): Promise<void> {
    const pendingLoadMore = this.#loadMorePromise;
    if (pendingLoadMore) {
      try {
        await pendingLoadMore;
      } catch {
        // The foreground request already owns its failure presentation. The update still refreshes.
      }
    }
    await this.load({ preserveArticleWindow: true });
  }

  async handleSubscriptionOperationsUpdated(): Promise<void> {
    if (!this.#selfSubscriptionEnabled()) return;
    await this.#loadSubscriptions();
  }

  async handleSubscriptionNotificationsUpdated(): Promise<void> {
    if (!this.#selfSubscriptionEnabled()) return;
    await this.#loadNotifications();
  }

  dismissSubscriptionToast(): void {
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: { ...state.selectedChannel.wechat, subscriptionToast: null },
      },
    }));
  }

  markSubscriptionNotificationSeen(notificationId: string): Promise<void> {
    if (!this.#selfSubscriptionEnabled()) return Promise.reject(selfSubscriptionDisabled());
    return this.#mutation(
      `notification:${notificationId}`,
      `hub.notification.seen:${notificationId}`,
      (id) => this.#client.markWechatSubscriptionNotificationSeen(notificationId, id),
      (seen) => {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              subscriptionNotifications: state.selectedChannel.wechat.subscriptionNotifications
                .map((notification) => notification.notificationId === seen.notificationId
                  ? { ...notification, seenAtMs: seen.seenAtMs }
                  : notification),
            },
          },
        }));
      },
    ).then(() => undefined);
  }

  async #loadSubscriptions(): Promise<void> {
    const before = this.#store.getState();
    if (!this.#selfSubscriptionEnabled()
      || before.account.access !== "active" || before.serviceInstanceId === null) return;
    const generation = ++this.#subscriptionGeneration;
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const [operations, memberships] = await Promise.all([
      this.#client.listWechatSubscriptionOperations(),
      this.#client.readWechatHubMemberships(),
    ]);
    if (!this.#readIsCurrent("subscriptions", generation, epoch)) return;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          subscriptionOperations: operations.data,
          hubMemberships: memberships.data,
          subscriptionQuota: memberships.quota,
          subscriptionsStatus: "ready",
          subscriptionsFailure: null,
        },
      },
    }));
  }

  async #loadNotifications(): Promise<void> {
    const before = this.#store.getState();
    if (!this.#selfSubscriptionEnabled()
      || before.account.access !== "active" || before.serviceInstanceId === null) return;
    const generation = ++this.#notificationGeneration;
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const notifications = await this.#client.listWechatSubscriptionNotifications();
    if (!this.#readIsCurrent("notifications", generation, epoch)) return;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          subscriptionNotifications: notifications.data,
        },
      },
    }));
    await this.#claimUnreadToast(notifications.data, epoch);
  }

  async #claimUnreadToast(
    notifications: readonly WechatSubscriptionNotificationResource[],
    epoch: ReadEpoch,
  ): Promise<void> {
    for (const notification of notifications) {
      if (notification.seenAtMs !== null) continue;
      try {
        const receipt = await this.#client.claimWechatSubscriptionToast(
          notification.notificationId,
          this.#requestId("selected-channel-toast"),
        );
        if (!this.#readIsCurrent("notifications", this.#notificationGeneration, epoch)) return;
        if (!receipt.claimed) continue;
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: { ...state.selectedChannel.wechat, subscriptionToast: notification },
          },
        }));
        return;
      } catch {
        // No renderer receipt is retained; the next hydration/event safely retries the durable claim.
        return;
      }
    }
  }

  #beginArticleRequest(): AbortController {
    this.#articleAbort?.abort();
    const controller = new AbortController();
    this.#articleAbort = controller;
    return controller;
  }

  #ensureAvatarScope(): void {
    const current = this.#store.getState();
    const scope = `${accountIdentity(current.account)}:${current.serviceInstanceId ?? ""}`;
    if (scope === this.#avatarScope) return;
    this.#avatarCache.clear();
    this.#avatarScope = scope;
  }

  #selfSubscriptionEnabled(): boolean {
    return this.#store.getState().account.access === "active";
  }

  #readEpoch(account: AccountSnapshot, serviceInstanceId: string): ReadEpoch {
    return {
      lifecycle: this.#readLifecycle,
      identity: accountIdentity(account),
      serviceInstanceId,
    };
  }

  #readIsCurrent(
    lane: "catalog" | "articles" | "refresh" | "subscriptions" | "notifications",
    generation: number,
    epoch: ReadEpoch,
  ): boolean {
    const current = this.#store.getState();
    const currentGeneration = lane === "catalog"
      ? this.#catalogGeneration
      : lane === "articles"
        ? this.#articleGeneration
        : lane === "refresh"
          ? this.#refreshGeneration
          : lane === "subscriptions"
            ? this.#subscriptionGeneration
            : this.#notificationGeneration;
    return generation === currentGeneration
      && epoch.lifecycle === this.#readLifecycle
      && accountIdentity(current.account) === epoch.identity
      && current.account.access === "active"
      && current.serviceInstanceId === epoch.serviceInstanceId;
  }

  #catalogMutation(
    lane: "catalog" | `membership:${string}`,
    intent: string,
    execute: (requestId: string) => Promise<WechatCatalogResource>,
  ): Promise<WechatCatalogResource> {
    return this.#mutation(lane, intent, execute, (value) => {
      this.#store.setState((state) => ({
        selectedChannel: {
          ...state.selectedChannel,
          wechat: {
            ...state.selectedChannel.wechat,
            catalog: value,
            catalogStatus: "ready",
          },
        },
      }));
    });
  }

  #articleMutation(
    articleId: string,
    intent: string,
    execute: (requestId: string) => Promise<WechatArticleResource>,
  ): Promise<WechatArticleResource> {
    return this.#mutation(`article:${articleId}`, intent, execute, (value) => {
      this.#store.setState((state) => ({
        selectedChannel: {
          ...state.selectedChannel,
          wechat: {
            ...state.selectedChannel.wechat,
            articles: upsertWechatArticle(state.selectedChannel.wechat.articles, value),
          },
        },
      }));
    });
  }

  async #mutation<T>(
    lane: string,
    intent: string,
    execute: (requestId: string) => Promise<T>,
    commit: (value: T) => void,
  ): Promise<T> {
    const before = this.#store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null) {
      throw selectedChannelUnavailable();
    }
    if (this.#mutationOwners.has(lane)) {
      throw new LocalApiError(409, {
        code: "request_in_flight",
        message: "A Selected Channel mutation is already in flight.",
        action: "Wait for the current Selected Channel operation to finish.",
      });
    }
    const owner = {};
    this.#mutationOwners.set(lane, owner);
    const identity = accountIdentity(before.account);
    const serviceInstanceId = before.serviceInstanceId;
    const scope = `selected-channel:${intent}`;
    const requestId = this.#pendingIds.get(scope) ?? this.#requestId("selected-channel");
    this.#pendingIds.set(scope, requestId);
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          ...(lane === "catalog" ? {
            catalogMutation: intent,
          } : {}),
          ...(lane.startsWith("membership:") ? {
            membershipMutations: {
              ...state.selectedChannel.wechat.membershipMutations,
              [lane.slice(11)]: intent,
            },
          } : {}),
          ...(lane.startsWith("article:") ? {
            articleMutations: {
              ...state.selectedChannel.wechat.articleMutations,
              [lane.slice(8)]: intent,
            },
          } : {}),
          ...(lane.startsWith("subscription:") ? {
            subscriptionMutation: intent,
          } : {}),
          ...(lane.startsWith("notification:") ? {
            notificationMutations: {
              ...state.selectedChannel.wechat.notificationMutations,
              [lane.slice(13)]: intent,
            },
          } : {}),
        },
      },
    }));
    try {
      const value = await execute(requestId);
      if (this.#pendingIds.get(scope) === requestId) this.#pendingIds.delete(scope);
      const current = this.#store.getState();
      if (
        this.#mutationOwners.get(lane) === owner
        && accountIdentity(current.account) === identity
        && current.account.access === "active"
        && current.serviceInstanceId === serviceInstanceId
      ) {
        commit(value);
        this.#clearMutationFailure(lane);
      }
      return value;
    } catch (error) {
      const current = this.#store.getState();
      if (
        this.#mutationOwners.get(lane) === owner
        && accountIdentity(current.account) === identity
        && current.account.access === "active"
        && current.serviceInstanceId === serviceInstanceId
      ) {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            wechat: {
              ...state.selectedChannel.wechat,
              ...(lane === "catalog" ? {
                catalogMutationFailure: wechatFailure(
                  error,
                  "wechat_catalog_mutation_failed",
                  "The WeChat catalog change was rejected.",
                  "Retry this catalog change.",
                ),
              } : {}),
              ...(lane.startsWith("membership:") ? {
                membershipFailures: {
                  ...state.selectedChannel.wechat.membershipFailures,
                  [lane.slice(11)]: wechatFailure(
                    error,
                    "wechat_membership_failed",
                    "The WeChat subscription change was rejected.",
                    "Retry this subscription change.",
                  ),
                },
              } : {}),
              ...(lane.startsWith("article:") ? {
                articleFailures: {
                  ...state.selectedChannel.wechat.articleFailures,
                  [lane.slice(8)]: wechatFailure(
                    error,
                    "wechat_article_download_failed",
                    "The WeChat article could not be downloaded.",
                    "Retry downloading this article.",
                  ),
                },
              } : {}),
              ...(lane.startsWith("subscription:") ? {
                subscriptionMutationFailure: wechatFailure(
                  error,
                  "wechat_subscription_failed",
                  "微信公众号订阅请求未完成。",
                  "请检查链接或网络后重试。",
                ),
              } : {}),
              ...(lane.startsWith("notification:") ? {
                notificationFailures: {
                  ...state.selectedChannel.wechat.notificationFailures,
                  [lane.slice(13)]: wechatFailure(
                    error,
                    "wechat_notification_seen_failed",
                    "通知状态未能同步。",
                    "请稍后重试。",
                  ),
                },
              } : {}),
            },
          },
        }));
      }
      throw presentWechatError(error);
    } finally {
      if (this.#mutationOwners.get(lane) === owner) {
        this.#mutationOwners.delete(lane);
        const current = this.#store.getState();
        if (
          accountIdentity(current.account) === identity
          && current.serviceInstanceId === serviceInstanceId
        ) {
          this.#store.setState((state) => ({
            selectedChannel: {
              ...state.selectedChannel,
              wechat: {
                ...state.selectedChannel.wechat,
                ...(lane === "catalog" ? { catalogMutation: null } : {}),
                ...(lane.startsWith("membership:") ? {
                  membershipMutations: omitKey(
                    state.selectedChannel.wechat.membershipMutations,
                    lane.slice(11),
                  ),
                } : {}),
                ...(lane.startsWith("article:") ? {
                  articleMutations: omitKey(
                    state.selectedChannel.wechat.articleMutations,
                    lane.slice(8),
                  ),
                } : {}),
                ...(lane.startsWith("subscription:") ? {
                  subscriptionMutation: null,
                } : {}),
                ...(lane.startsWith("notification:") ? {
                  notificationMutations: omitKey(
                    state.selectedChannel.wechat.notificationMutations,
                    lane.slice(13),
                  ),
                } : {}),
              },
            },
          }));
        }
      }
    }
  }

  #clearMutationFailure(lane: string): void {
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          ...(lane === "catalog" ? { catalogMutationFailure: null } : {}),
          ...(lane.startsWith("membership:") ? {
            membershipFailures: omitKey(
              state.selectedChannel.wechat.membershipFailures,
              lane.slice(11),
            ),
          } : {}),
          ...(lane.startsWith("article:") ? {
            articleFailures: omitKey(
              state.selectedChannel.wechat.articleFailures,
              lane.slice(8),
            ),
          } : {}),
          ...(lane.startsWith("subscription:") ? {
            subscriptionMutationFailure: null,
          } : {}),
          ...(lane.startsWith("notification:") ? {
            notificationFailures: omitKey(
              state.selectedChannel.wechat.notificationFailures,
              lane.slice(13),
            ),
          } : {}),
        },
      },
    }));
  }

}

function cappedNextOffset(nextOffset: number | null, retainedPages: number): number | null {
  return retainedPages >= MAX_RETAINED_ARTICLE_PAGES ? null : nextOffset;
}

function validatePageProgress(nextOffset: number | null, requestedOffset: number): void {
  if (nextOffset !== null && nextOffset <= requestedOffset) {
    throw LocalApiError.contract();
  }
}

function accountIdentity(account: AccountSnapshot): string {
  const capabilities = [...account.capabilities].sort().join(",");
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}:${capabilities}`;
}

function membershipKey(request: WechatSubscribeRequest): string {
  return request.kind === "catalog" ? request.accountId : `search:${request.fakeid}`;
}

function mergeWechatArticles(
  current: WechatArticleResource[],
  incoming: WechatArticleResource[],
): WechatArticleResource[] {
  const byId = new Map(current.map((article) => [article.articleId, article]));
  for (const article of incoming) byId.set(article.articleId, article);
  return [...byId.values()];
}

function upsertWechatArticle(
  current: WechatArticleResource[],
  article: WechatArticleResource,
): WechatArticleResource[] {
  return current.some((candidate) => candidate.articleId === article.articleId)
    ? current.map((candidate) => candidate.articleId === article.articleId ? article : candidate)
    : [article, ...current];
}

function upsertSubscriptionOperation(
  current: WechatSubscriptionOperationResource[],
  operation: WechatSubscriptionOperationResource,
): WechatSubscriptionOperationResource[] {
  return current.some((candidate) => candidate.operationId === operation.operationId)
    ? current.map((candidate) => (
        candidate.operationId === operation.operationId ? operation : candidate
      ))
    : [operation, ...current];
}

function upsertHubMembership(
  current: WechatHubMembershipResource[],
  membership: WechatHubMembershipResource,
): WechatHubMembershipResource[] {
  return current.some((candidate) => candidate.source.sourceId === membership.source.sourceId)
    ? current.map((candidate) => (
        candidate.source.sourceId === membership.source.sourceId ? membership : candidate
      ))
    : [membership, ...current];
}

function selectedChannelUnavailable(): LocalApiError {
  return new LocalApiError(401, {
    code: "account_required",
    message: "Cata sign-in is required.",
    action: "Sign in and retry.",
  });
}

function selfSubscriptionDisabled(): LocalApiError {
  return new LocalApiError(403, {
    code: "wechat_self_subscription_disabled",
    message: "微信公众号自订阅尚未对当前账号开放。",
    action: "如需使用，请联系管理员开通。",
  });
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function wechatFailure(
  error: unknown,
  code: string,
  message: string,
  action: string,
): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
  return failure.code === "selected_channel_unavailable"
    ? {
        ...failure,
        message: "微信公众号功能暂时不可用。",
        action: "请重启 Cata 后重试。",
      }
    : failure;
}

function presentWechatRequest<T>(request: Promise<T>): Promise<T> {
  return request.catch((error: unknown) => {
    throw presentWechatError(error);
  });
}

function presentWechatError(error: unknown): unknown {
  if (!(error instanceof LocalApiError) || error.code !== "selected_channel_unavailable") {
    return error;
  }
  return new LocalApiError(error.status, {
    code: error.code,
    message: "微信公众号功能暂时不可用。",
    action: "请重启 Cata 后重试。",
    retryable: error.retryable ?? undefined,
    diagnostic: error.diagnostic ?? undefined,
  });
}

function settledReason(result: PromiseSettledResult<unknown>): unknown {
  return result.status === "rejected" ? result.reason : undefined;
}
