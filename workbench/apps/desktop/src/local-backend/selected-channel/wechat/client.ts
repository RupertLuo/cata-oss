import {
  decodeWechatArticle,
  decodeWechatArticlePage,
  decodeWechatCatalog,
  decodeWechatContent,
  decodeWechatHubMembershipList,
  decodeWechatRefreshStatus,
  decodeWechatSearch,
  decodeWechatSubscriptionOperation,
  decodeWechatSubscriptionOperationList,
  decodeWechatSubscriptionQuota,
  decodeWechatSubscriptionNotificationList,
  decodeWechatSubscriptionNotificationSeen,
  decodeWechatSubscriptionToastReceipt,
  WechatContractError,
  type WechatArticlePageResource,
  type WechatArticleQuery,
  type WechatArticleResource,
  type WechatCatalogResource,
  type WechatCategoryAssignmentRequest,
  type WechatCategoryCreateRequest,
  type WechatCategoryReorderRequest,
  type WechatCategoryUpdateRequest,
  type WechatContentResource,
  type WechatHubMembershipListResource,
  type WechatHubMembershipResource,
  type WechatRefreshStatusResource,
  type WechatSearchResource,
  type WechatArticleLinkSubscriptionRequest,
  type WechatSubscriptionOperationListResource,
  type WechatSubscriptionOperationResource,
  type WechatSubscriptionQuotaResource,
  type WechatSubscriptionNotificationListResource,
  type WechatSubscriptionNotificationSeenResource,
  type WechatSubscriptionToastReceiptResource,
  type WechatSubscribeRequest,
  type WechatSubscriptionRequest,
} from "./contracts";

export type {
  WechatArticlePageResource,
  WechatArticleQuery,
  WechatArticleResource,
  WechatCatalogResource,
  WechatCategoryAssignmentRequest,
  WechatCategoryCreateRequest,
  WechatCategoryReorderRequest,
  WechatCategoryUpdateRequest,
  WechatContentResource,
  WechatHubMembershipListResource,
  WechatHubMembershipResource,
  WechatRefreshStatusResource,
  WechatSearchResource,
  WechatArticleLinkSubscriptionRequest,
  WechatSubscriptionOperationListResource,
  WechatSubscriptionOperationResource,
  WechatSubscriptionQuotaResource,
  WechatSubscriptionNotificationListResource,
  WechatSubscriptionNotificationSeenResource,
  WechatSubscriptionToastReceiptResource,
  WechatSubscribeRequest,
  WechatSubscriptionRequest,
} from "./contracts";

export interface WechatClient {
  readWechatHubMemberships(): Promise<WechatHubMembershipListResource>;
  unsubscribeWechatHubSource(
    sourceId: string,
    requestId: string,
  ): Promise<WechatHubMembershipListResource>;
  submitWechatArticleLink(
    request: WechatArticleLinkSubscriptionRequest,
    requestId: string,
  ): Promise<WechatSubscriptionOperationResource>;
  listWechatSubscriptionOperations(): Promise<WechatSubscriptionOperationListResource>;
  readWechatSubscriptionQuota(): Promise<WechatSubscriptionQuotaResource>;
  listWechatSubscriptionNotifications(): Promise<WechatSubscriptionNotificationListResource>;
  markWechatSubscriptionNotificationSeen(
    notificationId: string,
    requestId: string,
  ): Promise<WechatSubscriptionNotificationSeenResource>;
  claimWechatSubscriptionToast(
    notificationId: string,
    requestId: string,
  ): Promise<WechatSubscriptionToastReceiptResource>;
  readWechatCatalog(): Promise<WechatCatalogResource>;
  searchWechatAccounts(query: string): Promise<WechatSearchResource>;
  subscribeWechatAccount(
    request: WechatSubscribeRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  setWechatSubscription(
    accountId: string,
    request: WechatSubscriptionRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  setAllWechatSubscriptions(
    request: WechatSubscriptionRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  assignWechatCategory(
    accountId: string,
    request: WechatCategoryAssignmentRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  createWechatCategory(
    request: WechatCategoryCreateRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  updateWechatCategory(
    categoryId: string,
    request: WechatCategoryUpdateRequest,
    requestId: string,
  ): Promise<WechatCatalogResource>;
  deleteWechatCategory(categoryId: string, requestId: string): Promise<WechatCatalogResource>;
  reorderWechatCategories(request: WechatCategoryReorderRequest, requestId: string): Promise<WechatCatalogResource>;
  listWechatArticles(
    query?: WechatArticleQuery,
    signal?: AbortSignal,
  ): Promise<WechatArticlePageResource>;
  readWechatArticleRefreshStatus(): Promise<WechatRefreshStatusResource>;
  downloadWechatArticle(articleId: string, requestId: string): Promise<WechatArticleResource>;
  readWechatContent(articleId: string): Promise<WechatContentResource>;
  readWechatAccountAvatar(accountId: string): Promise<Blob>;
  readWechatSearchAvatar(fakeid: string): Promise<Blob>;
}

interface WechatTransport {
  request<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    requestId: string,
    body: unknown,
    decode: (value: unknown) => T,
  ): Promise<T>;
  requestBlob(path: string, maximumBytes: number): Promise<Blob>;
  segment(value: string): string;
  contractError(): Error;
}

export function createWechatClient(transport: WechatTransport): WechatClient {
  const { mutation, request, requestBlob, segment } = transport;
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch (error) {
      if (error instanceof WechatContractError) throw transport.contractError();
      throw error;
    }
  };
  return {
    readWechatHubMemberships: () => request(
      "/v1/selected-channel/wechat/subscriptions",
      decode(decodeWechatHubMembershipList),
    ),
    unsubscribeWechatHubSource: (sourceId, requestId) => mutation(
      `/v1/selected-channel/wechat/subscriptions/${segment(sourceId)}`,
      "DELETE",
      requestId,
      undefined,
      decode(decodeWechatHubMembershipList),
    ),
    submitWechatArticleLink: (body, requestId) => mutation(
      "/v1/selected-channel/wechat/subscriptions",
      "POST",
      requestId,
      body,
      decode(decodeWechatSubscriptionOperation),
    ),
    listWechatSubscriptionOperations: () => request(
      "/v1/selected-channel/wechat/subscription-operations?limit=100",
      decode(decodeWechatSubscriptionOperationList),
    ),
    readWechatSubscriptionQuota: () => request(
      "/v1/selected-channel/wechat/subscriptions/quota",
      decode(decodeWechatSubscriptionQuota),
    ),
    listWechatSubscriptionNotifications: () => request(
      "/v1/selected-channel/wechat/subscription-notifications?limit=100",
      decode(decodeWechatSubscriptionNotificationList),
    ),
    markWechatSubscriptionNotificationSeen: (notificationId, requestId) => mutation(
      `/v1/selected-channel/wechat/subscription-notifications/${segment(notificationId)}/seen`,
      "POST",
      requestId,
      undefined,
      decode(decodeWechatSubscriptionNotificationSeen),
    ),
    claimWechatSubscriptionToast: (notificationId, requestId) => mutation(
      `/v1/selected-channel/wechat/subscription-notifications/${segment(notificationId)}/toast-receipt`,
      "POST",
      requestId,
      undefined,
      decode(decodeWechatSubscriptionToastReceipt),
    ),
    readWechatCatalog: () => request(
      "/v1/selected-channel/wechat/catalog", decode(decodeWechatCatalog),
    ),
    searchWechatAccounts: (query) => request(
      `/v1/selected-channel/wechat/accounts/search?query=${encodeURIComponent(query)}`,
      decode(decodeWechatSearch),
    ),
    subscribeWechatAccount: (body, requestId) => mutation(
      "/v1/selected-channel/wechat/accounts",
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    setWechatSubscription: (accountId, body, requestId) => mutation(
      `/v1/selected-channel/wechat/accounts/${segment(accountId)}/subscription`,
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    setAllWechatSubscriptions: (body, requestId) => mutation(
      "/v1/selected-channel/wechat/accounts/subscription",
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    assignWechatCategory: (accountId, body, requestId) => mutation(
      `/v1/selected-channel/wechat/accounts/${segment(accountId)}/category`,
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    createWechatCategory: (body, requestId) => mutation(
      "/v1/selected-channel/wechat/categories",
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    updateWechatCategory: (categoryId, body, requestId) => mutation(
      `/v1/selected-channel/wechat/categories/${segment(categoryId)}`,
      "PUT",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    deleteWechatCategory: (categoryId, requestId) => mutation(
      `/v1/selected-channel/wechat/categories/${segment(categoryId)}`,
      "DELETE",
      requestId,
      undefined,
      decode(decodeWechatCatalog),
    ),
    reorderWechatCategories: (body, requestId) => mutation(
      "/v1/selected-channel/wechat/categories/reorder",
      "POST",
      requestId,
      body,
      decode(decodeWechatCatalog),
    ),
    listWechatArticles: (query = {}, signal) => request(
      `/v1/selected-channel/wechat/articles${wechatArticleQueryString(query, transport.contractError)}`,
      decode(decodeWechatArticlePage),
      signal,
    ),
    readWechatArticleRefreshStatus: () => request(
      "/v1/selected-channel/wechat/articles/refresh/status",
      decode(decodeWechatRefreshStatus),
    ),
    downloadWechatArticle: (articleId, requestId) => mutation(
      `/v1/selected-channel/wechat/articles/${segment(articleId)}/download`,
      "POST",
      requestId,
      undefined,
      decode(decodeWechatArticle),
    ),
    readWechatContent: (articleId) => request(
      `/v1/selected-channel/wechat/articles/${segment(articleId)}/content`,
      decode(decodeWechatContent),
    ),
    readWechatAccountAvatar: (accountId) => requestBlob(
      `/v1/selected-channel/wechat/accounts/${segment(accountId)}/avatar`,
      2 * 1024 * 1024,
    ),
    readWechatSearchAvatar: (fakeid) => requestBlob(
      `/v1/selected-channel/wechat/search-candidates/avatar?${new URLSearchParams({ fakeid })}`,
      2 * 1024 * 1024,
    ),
  };
}

function wechatArticleQueryString(
  query: WechatArticleQuery,
  contractError: () => Error,
): string {
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
    throw contractError();
  }
  const sort = query.sort ?? "publishedNewest";
  const sorts = ["publishedNewest", "publishedOldest", "discoveredNewest", "discoveredOldest"];
  if (!sorts.includes(sort)) throw contractError();
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit), sort });
  if (query.categoryId !== undefined) params.set("categoryId", query.categoryId);
  if (query.accountId !== undefined) params.set("accountId", query.accountId);
  if (query.downloadState !== undefined) params.set("downloadState", query.downloadState);
  return `?${params}`;
}
