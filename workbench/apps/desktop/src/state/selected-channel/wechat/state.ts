import type { EventEnvelope } from "../../../local-backend/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import {
  decodeWechatRefreshStatus,
  type WechatArticleFilters,
  type WechatArticleResource,
  type WechatCatalogResource,
  type WechatHubMembershipResource,
  type WechatRefreshStatusResource,
  type WechatSubscriptionOperationResource,
  type WechatSubscriptionQuotaResource,
  type WechatSubscriptionNotificationResource,
} from "../../../local-backend/selected-channel/wechat";

export interface WechatChannelState {
  selfSubscriptionEnabled: boolean;
  catalog: WechatCatalogResource | null;
  articles: WechatArticleResource[];
  nextOffset: number | null;
  articlesCapped: boolean;
  filters: WechatArticleFilters;
  catalogStatus: "idle" | "loading" | "ready" | "error";
  articlesStatus: "idle" | "loading" | "ready" | "error";
  refreshStatus: WechatRefreshStatusResource;
  subscriptionOperations: WechatSubscriptionOperationResource[];
  hubMemberships: WechatHubMembershipResource[];
  subscriptionQuota: WechatSubscriptionQuotaResource | null;
  subscriptionsStatus: "idle" | "loading" | "ready" | "error";
  subscriptionMutation: string | null;
  subscriptionNotifications: WechatSubscriptionNotificationResource[];
  subscriptionToast: WechatSubscriptionNotificationResource | null;
  notificationMutations: Record<string, string>;
  notificationFailures: Record<string, AppFailure>;
  catalogMutation: string | null;
  membershipMutations: Record<string, string>;
  articleMutations: Record<string, string>;
  catalogFailure: AppFailure | null;
  articlesFailure: AppFailure | null;
  refreshStatusFailure: AppFailure | null;
  subscriptionsFailure: AppFailure | null;
  subscriptionMutationFailure: AppFailure | null;
  catalogMutationFailure: AppFailure | null;
  membershipFailures: Record<string, AppFailure>;
  articleFailures: Record<string, AppFailure>;
}

export function initialWechatChannelState(): WechatChannelState {
  return {
    selfSubscriptionEnabled: false,
    catalog: null,
    articles: [],
    nextOffset: null,
    articlesCapped: false,
    filters: {},
    catalogStatus: "idle",
    articlesStatus: "idle",
    refreshStatus: {
      status: "idle",
      phase: null,
      completed: 0,
      total: 0,
      summary: null,
      errorCode: null,
    },
    subscriptionOperations: [],
    hubMemberships: [],
    subscriptionQuota: null,
    subscriptionsStatus: "idle",
    subscriptionMutation: null,
    subscriptionNotifications: [],
    subscriptionToast: null,
    notificationMutations: {},
    notificationFailures: {},
    catalogMutation: null,
    membershipMutations: {},
    articleMutations: {},
    catalogFailure: null,
    articlesFailure: null,
    refreshStatusFailure: null,
    subscriptionsFailure: null,
    subscriptionMutationFailure: null,
    catalogMutationFailure: null,
    membershipFailures: {},
    articleFailures: {},
  };
}

export function reduceWechatChannelEvent(
  state: WechatChannelState,
  event: EventEnvelope,
): WechatChannelState | null {
  if (event.kind !== "selectedChannel.wechat.refreshProgress") return null;
  return {
    ...state,
    refreshStatus: decodeWechatRefreshStatus(event.payload),
  };
}
