import { Search } from "lucide-react";
import { useEffect, useState } from "react";

import type {
  WechatCatalogResource,
  WechatHubMembershipResource,
  WechatSubscriptionQuotaResource,
} from "../../../local-backend/selected-channel/wechat";
import { WechatCategoryBoard } from "./WechatCategoryBoard";
import { WechatPersonalizedSubscriptionGroup } from "./WechatPersonalizedSubscriptionGroup";
import type { WechatConfigurationController } from "./useWechatConfigurationController";

const PERSONALIZED_FILTER = "personalized-subscriptions";

export function WechatCatalogView({
  catalog,
  controller,
  memberships,
  onUnsubscribeHubSource,
  quota,
  selfSubscriptionEnabled,
  subscriptionBusy,
}: {
  catalog: WechatCatalogResource;
  controller: WechatConfigurationController;
  memberships: readonly WechatHubMembershipResource[];
  onUnsubscribeHubSource: (sourceId: string) => Promise<unknown> | unknown;
  quota: WechatSubscriptionQuotaResource | null;
  selfSubscriptionEnabled: boolean;
  subscriptionBusy: boolean;
}) {
  const [contentRoot, setContentRoot] = useState<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState<2 | 3>(() => (
    typeof window.matchMedia === "function"
      && window.matchMedia("(max-width: 980px)").matches
      ? 2
      : 3
  ));
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 980px)");
    const change = () => setColumns(media.matches ? 2 : 3);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const subscribedCount = controller.projection.subscribedCount;
  const followedCount = subscribedCount + (selfSubscriptionEnabled ? memberships.length : 0);
  const personalizedVisible = selfSubscriptionEnabled && (
    controller.filter === PERSONALIZED_FILTER
    || memberships.length > 0 && (
      controller.filter === "all" || controller.filter === "selected"
    )
  );
  const normalizedQuery = controller.directoryQuery.trim().toLocaleLowerCase();
  const visibleMemberships = normalizedQuery
    ? memberships.filter(({ source }) => source.displayName.toLocaleLowerCase().includes(normalizedQuery))
    : memberships;
  const management = controller.filter === "all";
  return (
    <div className="wechat-config-layout">
      <aside aria-label="公众号分类筛选" className="wechat-config-filters">
        <strong>查看范围</strong>
        <button
          aria-current={controller.filter === "all" ? "page" : undefined}
          onClick={() => controller.setFilter("all")}
          type="button"
        >
          <span>全部公众号</span><small>{catalog.accounts.length}</small>
        </button>
        <button
          aria-label={`我的关注 ${followedCount}`}
          aria-current={controller.filter === "selected" ? "page" : undefined}
          onClick={() => controller.setFilter("selected")}
          type="button"
        >
          <span>我的关注</span><small>{followedCount}</small>
        </button>
        <span className="wechat-filter-caption">分类</span>
        {controller.projection.selectedCategories.map((category) => (
          <button
            aria-label={`${category.displayName} ${category.count}`}
            aria-current={controller.filter === category.categoryId ? "page" : undefined}
            key={category.categoryId}
            onClick={() => controller.setFilter(category.categoryId)}
            type="button"
          >
            <span>{category.displayName}</span>
            <small>{category.count}</small>
          </button>
        ))}
        {selfSubscriptionEnabled ? (
          <button
            aria-label={`个性化关注 ${quota ? `${quota.used} / ${quota.limit}` : `${memberships.length} / 20`}`}
            aria-current={controller.filter === PERSONALIZED_FILTER ? "page" : undefined}
            onClick={() => controller.setFilter(PERSONALIZED_FILTER)}
            type="button"
          >
            <span>个性化关注</span>
            <small>{quota ? `${quota.used}/${quota.limit}` : `${memberships.length}/20`}</small>
          </button>
        ) : null}
      </aside>

      <div className="wechat-config-content" ref={setContentRoot}>
        <div className="wechat-config-toolbar">
          <label className="wechat-directory-search">
            <Search aria-hidden="true" size={16} />
            <input
              aria-label="筛选公众号目录"
              onChange={(event) => controller.setDirectoryQuery(event.currentTarget.value)}
              placeholder="筛选已加载的公众号目录"
              ref={controller.searchInputRef}
              role="searchbox"
              value={controller.directoryQuery}
            />
          </label>
          {management ? (
            <div className="wechat-config-toolbar-actions">
              <button
                className="secondary-button"
                disabled={controller.locked || controller.membershipBlocked || catalog.accounts.length === 0 || subscribedCount === catalog.accounts.length}
                onClick={() => void controller.runMutation(() => controller.actions.onSetAllSubscriptions({
                  subscribed: true,
                  clearHistory: false,
                }))}
                type="button"
              >订阅全部</button>
              <button
                className="secondary-button"
                disabled={controller.locked || controller.membershipBlocked || subscribedCount === 0}
                onClick={controller.requestBulkCancel}
                type="button"
              >取消全部订阅</button>
            </div>
          ) : null}
        </div>

        <div className="wechat-category-board">
          <WechatCategoryBoard columns={columns} controller={controller} root={contentRoot} />
          {personalizedVisible ? (
            <WechatPersonalizedSubscriptionGroup
              busy={subscriptionBusy}
              memberships={visibleMemberships}
              onUnsubscribe={onUnsubscribeHubSource}
              quota={quota}
              searching={normalizedQuery.length > 0}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
