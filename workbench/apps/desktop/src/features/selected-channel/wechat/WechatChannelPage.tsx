import { Rss } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { WechatArticleFilters, WechatArticleResource } from "../../../local-backend/selected-channel/wechat";
import type { WechatChannelState } from "../../../state/selected-channel/wechat/state";
import type { WechatChannelActions } from "../../../state/selected-channel/wechat/binding";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { WechatArticleList } from "./WechatArticleList";
import { WechatEmbeddedReader } from "./WechatEmbeddedReader";
import { WechatListToolbar } from "./WechatListToolbar";
import {
  WechatConfigurationDrawer,
} from "./WechatConfigurationDrawer";
import "./wechat.css";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";
import { WechatSubscriptionNotifications } from "./WechatSubscriptionNotifications";

export function WechatChannelPage({
  actions,
  active,
  channel,
  onRetry,
}: {
  actions: WechatChannelActions;
  active: boolean;
  channel: WechatChannelState;
  onRetry?: () => void;
}) {
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [selectedArticle, setSelectedArticle] = useState<WechatArticleResource | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const filterRequestRef = useRef(0);
  const lastUpdate = channel.catalog?.accounts.reduce<number | null>(
    (latest, account) => account.lastUpdateSuccessAtMs !== null
      && (latest === null || account.lastUpdateSuccessAtMs > latest)
      ? account.lastUpdateSuccessAtMs
      : latest,
    null,
  ) ?? null;
  const subscribedAccounts = channel.catalog?.accounts.filter((account) => account.subscribed) ?? [];
  const catchingUp = subscribedAccounts.some((account) => account.syncState === "catchingUp");
  const waitingFirstSync = channel.articles.length === 0
    && subscribedAccounts.length > 0
    && subscribedAccounts.some((account) => account.syncState === "waitingFirstSync");
  const hasSubscriptions = channel.catalog?.accounts.some((account) => account.subscribed) === true;
  const allReadFailures = [
    ["catalog", "微信公众号目录加载失败", channel.catalogFailure] as const,
    ["articles", "微信公众号文章加载失败", channel.articlesFailure] as const,
    ["refresh-status", "微信公众号同步状态加载失败", channel.refreshStatusFailure] as const,
    ...(channel.selfSubscriptionEnabled
      ? [["subscriptions", "微信公众号自订阅状态加载失败", channel.subscriptionsFailure] as const]
      : []),
  ].filter((entry) => entry[2] !== null);
  const allMutationFailures = [
    ...(channel.catalogMutationFailure
      ? [["catalog-mutation", "微信公众号配置操作失败", channel.catalogMutationFailure] as const]
      : []),
    ...(channel.selfSubscriptionEnabled && channel.subscriptionMutationFailure
      ? [["subscription-mutation", "微信公众号链接订阅失败", channel.subscriptionMutationFailure] as const]
      : []),
    ...Object.entries(channel.membershipFailures).map(([key, failure]) => (
      [`membership:${key}`, "微信公众号订阅操作失败", failure] as const
    )),
    ...Object.entries(channel.articleFailures).map(([key, failure]) => (
      [`article:${key}`, "微信公众号文章下载失败", failure] as const
    )),
    ...(channel.selfSubscriptionEnabled ? Object.entries(channel.notificationFailures) : []).map(([key, failure]) => (
      [`notification:${key}`, "微信公众号通知状态同步失败", failure] as const
    )),
  ];
  const sharedUnavailable = [...allReadFailures, ...allMutationFailures]
    .find(([, , failure]) => failure?.code === "selected_channel_unavailable")?.[2] ?? null;
  const readFailures = allReadFailures.filter(
    ([, , failure]) => failure?.code !== "selected_channel_unavailable",
  );
  const mutationFailures = allMutationFailures.filter(
    ([, , failure]) => failure?.code !== "selected_channel_unavailable",
  );
  const configurationFailures = [
    ...(channel.catalogMutationFailure ? [{
      failure: channel.catalogMutationFailure,
      key: "catalog",
    }] : []),
    ...(channel.selfSubscriptionEnabled && channel.subscriptionsFailure ? [{
      failure: channel.subscriptionsFailure,
      key: "subscriptions",
    }] : []),
    ...(channel.selfSubscriptionEnabled && channel.subscriptionMutationFailure ? [{
      failure: channel.subscriptionMutationFailure,
      key: "subscription-mutation",
    }] : []),
    ...(channel.selfSubscriptionEnabled ? Object.entries(channel.notificationFailures) : []).map(([key, failure]) => ({
      failure,
      key: `notification:${key}`,
    })),
    ...Object.entries(channel.membershipFailures).map(([key, failure]) => ({
      failure,
      key: `membership:${key}`,
    })),
  ].filter(({ failure }) => failure.code !== "selected_channel_unavailable");
  const visibleMutationFailures = configurationOpen
    ? mutationFailures.filter(([key]) => key.startsWith("article:"))
    : mutationFailures;
  useLayoutEffect(() => {
    if (selectedArticle === null && listScrollRef.current) {
      listScrollRef.current.scrollTop = savedScrollTopRef.current;
    }
  }, [selectedArticle]);

  const openArticle = useCallback((article: WechatArticleResource) => {
    savedScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
    setSelectedArticle(article);
  }, []);
  const changeFilters = useCallback(async (filters: WechatArticleFilters) => {
    const request = ++filterRequestRef.current;
    try {
      await actions.setFilters(filters);
      if (request === filterRequestRef.current && listScrollRef.current) {
        listScrollRef.current.scrollTop = 0;
      }
    } catch (error) {
      recordFailure("wechat.filters.change", error);
    }
  }, [actions.setFilters]);
  const loadMore = useCallback(() => {
    void (async () => actions.loadMore())().catch(recordFailureHandler("wechat.load-more"));
  }, [actions.loadMore]);
  const retry = onRetry;

  return (
    <div className="wechat-channel-page">
      {channel.selfSubscriptionEnabled ? (
        <WechatSubscriptionNotifications
          notifications={[]}
          onDismissToast={actions.dismissSubscriptionToast}
          onMarkSeen={actions.markSubscriptionNotificationSeen}
          toast={channel.subscriptionToast}
        />
      ) : null}
      {sharedUnavailable ? (
        <ErrorNotice compact context="微信公众号暂时不可用" failure={sharedUnavailable} />
      ) : null}
      {(sharedUnavailable || readFailures.length > 0) && retry ? (
        <button
          aria-label="重新加载微信公众号"
          className="secondary-button compact"
          onClick={retry}
          type="button"
        >
          重新加载
        </button>
      ) : null}
      {selectedArticle ? (
        <WechatEmbeddedReader
          active={active}
          article={selectedArticle}
          downloading={channel.articleMutations[selectedArticle.articleId]?.startsWith("article.download:") === true}
          onBack={() => setSelectedArticle(null)}
          onDownload={actions.downloadArticle}
          onLoadContent={actions.loadContent}
          failure={channel.articleFailures[selectedArticle.articleId]?.code === "selected_channel_unavailable"
            ? null
            : channel.articleFailures[selectedArticle.articleId] ?? null}
        />
      ) : (
        <div className="wechat-channel-scroll" data-testid="wechat-list-scroller" ref={listScrollRef}>
          <section aria-label="公众号文章" className="wechat-article-section">
            <WechatListToolbar
              accounts={channel.catalog?.accounts ?? []}
              catchingUp={catchingUp}
              categories={channel.catalog?.categories ?? []}
              configurationDisabled={!channel.catalog}
              filters={channel.filters}
              lastUpdate={lastUpdate}
              onConfigure={() => setConfigurationOpen(true)}
              onFiltersChange={changeFilters}
              refreshStatus={channel.refreshStatus}
            />
            {channel.catalog && !hasSubscriptions ? (
              <section aria-label="首次订阅公众号" className="wechat-subscription-onboarding">
                <span><Rss aria-hidden="true" size={24} /></span>
                <h2>订阅公众号，开始建立你的精选频道</h2>
                <p>从平台提供的公众号中选择订阅；首次订阅完成后会自动同步最新文章。</p>
                <button
                  className="primary-button"
                  onClick={() => setConfigurationOpen(true)}
                  type="button"
                >
                  立即订阅公众号
                </button>
              </section>
            ) : null}
            {[...readFailures, ...visibleMutationFailures].map(([key, context, failure]) => (
              <ErrorNotice compact context={context} failure={failure!} key={key} />
            ))}
            <WechatArticleList
              accounts={channel.catalog?.accounts ?? []}
              articles={channel.articles}
              capped={channel.articlesCapped}
              emptyState={waitingFirstSync ? "waitingFirstSync" : "empty"}
              loading={channel.articlesStatus === "loading"}
              articleMutations={channel.articleMutations}
              nextOffset={channel.nextOffset}
              onDownloadArticle={actions.downloadArticle}
              onLoadAccountAvatar={actions.loadAccountAvatar}
              onLoadMore={loadMore}
              onOpenArticle={openArticle}
              onReloadLatest={() => void changeFilters(channel.filters)}
              refreshStatus={channel.refreshStatus}
              scrollRootRef={listScrollRef}
            />
          </section>
          {channel.catalog ? (
            <WechatConfigurationDrawer
              actions={{
                onAssignCategory: actions.assignCategory,
                onClose: () => setConfigurationOpen(false),
                onDeleteCategory: actions.deleteCategory,
                onLoadAccountAvatar: actions.loadAccountAvatar,
                onSetAllSubscriptions: actions.setAllSubscriptions,
                onSetSubscription: actions.setSubscription,
                onSubscribe: actions.subscribe,
                onSubmitArticleLink: actions.submitArticleLink,
                onUnsubscribeHubSource: actions.unsubscribeHubSource,
                onMarkSubscriptionNotificationSeen: actions.markSubscriptionNotificationSeen,
                onUpdateCategory: actions.updateCategory,
              }}
              busy={{
                catalog: channel.catalogMutation !== null,
                membership: channel.membershipMutations,
              }}
              catalog={channel.catalog}
              failures={configurationFailures}
              open={configurationOpen}
              operations={channel.subscriptionOperations}
              memberships={channel.hubMemberships}
              notifications={channel.subscriptionNotifications}
              quota={channel.subscriptionQuota}
              subscriptionBusy={channel.subscriptionMutation !== null}
              selfSubscriptionEnabled={channel.selfSubscriptionEnabled}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
