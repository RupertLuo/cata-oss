import { useMemo } from "react";

import type {
  WechatArticleFilters,
  WechatArticleResource,
  WechatCategoryAssignmentRequest,
  WechatContentResource,
  WechatSearchResource,
  WechatSubscribeRequest,
  WechatSubscriptionRequest,
  WechatSubscriptionOperationResource,
} from "../../../local-backend/selected-channel/wechat";
import type { WechatChannelController } from "./controller";
import type { WechatChannelState } from "./state";

export interface WechatChannelActions {
  setFilters(filters: WechatArticleFilters): Promise<unknown> | unknown;
  loadMore(): Promise<unknown> | unknown;
  downloadArticle(articleId: string): Promise<WechatArticleResource>;
  loadAccountAvatar(accountId: string): Promise<string>;
  loadContent(articleId: string): Promise<WechatContentResource>;
  loadSearchAvatar(fakeid: string): Promise<string>;
  searchAccounts(query: string): Promise<WechatSearchResource>;
  subscribe(request: WechatSubscribeRequest): Promise<unknown> | unknown;
  submitArticleLink(articleUrl: string): Promise<WechatSubscriptionOperationResource>;
  unsubscribeHubSource(sourceId: string): Promise<void>;
  markSubscriptionNotificationSeen(notificationId: string): Promise<void>;
  dismissSubscriptionToast(): void;
  setSubscription(
    accountId: string,
    request: WechatSubscriptionRequest,
  ): Promise<unknown> | unknown;
  setAllSubscriptions(request: WechatSubscriptionRequest): Promise<unknown> | unknown;
  assignCategory(
    accountId: string,
    request: WechatCategoryAssignmentRequest,
  ): Promise<unknown> | unknown;
  createCategory(displayName: string): Promise<unknown> | unknown;
  updateCategory(categoryId: string, displayName: string): Promise<unknown> | unknown;
  deleteCategory(categoryId: string): Promise<unknown> | unknown;
  reorderCategories(categoryIds: string[]): Promise<unknown> | unknown;
}

export interface WechatChannelBindingActions extends WechatChannelActions {
  load(): Promise<unknown> | unknown;
}

export interface WechatChannelBinding {
  state: WechatChannelState;
  actions: WechatChannelBindingActions;
}

export function useWechatChannelBinding(
  state: WechatChannelState,
  controller: WechatChannelController,
): WechatChannelBinding {
  const actions = useMemo<WechatChannelBindingActions>(() => ({
    assignCategory: (accountId, request) => controller.assignCategory(accountId, request),
    createCategory: (displayName) => controller.createCategory(displayName),
    deleteCategory: (categoryId) => controller.deleteCategory(categoryId),
    downloadArticle: (articleId) => controller.downloadArticle(articleId),
    load: () => controller.load(),
    loadAccountAvatar: (accountId) => controller.loadAccountAvatar(accountId),
    loadContent: (articleId) => controller.loadContent(articleId),
    loadMore: () => controller.loadMore(),
    loadSearchAvatar: (fakeid) => controller.loadSearchAvatar(fakeid),
    reorderCategories: (categoryIds) => controller.reorderCategories(categoryIds),
    searchAccounts: (query) => controller.searchAccounts(query),
    setAllSubscriptions: (request) => controller.setAllSubscriptions(request),
    setFilters: (filters) => controller.setFilters(filters),
    setSubscription: (accountId, request) => controller.setSubscription(accountId, request),
    subscribe: (request) => controller.subscribe(request),
    submitArticleLink: (articleUrl) => controller.submitArticleLink(articleUrl),
    unsubscribeHubSource: (sourceId) => controller.unsubscribeHubSource(sourceId),
    markSubscriptionNotificationSeen: (notificationId) => (
      controller.markSubscriptionNotificationSeen(notificationId)
    ),
    dismissSubscriptionToast: () => controller.dismissSubscriptionToast(),
    updateCategory: (categoryId, displayName) => controller.updateCategory(categoryId, displayName),
  }), [controller]);
  return useMemo(() => ({ actions, state }), [actions, state]);
}
