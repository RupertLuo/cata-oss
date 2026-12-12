import { useState } from "react";

import type {
  WechatHubMembershipResource,
  WechatSubscriptionQuotaResource,
} from "../../../local-backend/selected-channel/wechat";

export function WechatPersonalizedSubscriptionGroup({
  busy,
  memberships,
  onUnsubscribe,
  quota,
  searching,
}: {
  busy: boolean;
  memberships: readonly WechatHubMembershipResource[];
  onUnsubscribe: (sourceId: string) => Promise<unknown> | unknown;
  quota: WechatSubscriptionQuotaResource | null;
  searching: boolean;
}) {
  const [confirmingSourceId, setConfirmingSourceId] = useState<string | null>(null);

  const unsubscribe = async (sourceId: string) => {
    try {
      await onUnsubscribe(sourceId);
      setConfirmingSourceId(null);
    } catch {
      // The account-scoped controller renders the sanitized mutation failure.
    }
  };

  return (
    <section aria-label="个性化关注" className="wechat-category-group wechat-personalized-category" role="group">
      <header>
        <div>
          <strong>个性化关注</strong>
          <small>{quota ? `${quota.used} / ${quota.limit}` : `${memberships.length} / 20`}</small>
        </div>
      </header>
      {memberships.length === 0 ? (
        <div className="wechat-account-grid">
          <p className="wechat-group-empty">
            {searching ? "没有匹配的个性化关注" : "还没有个性化关注的公众号"}
          </p>
        </div>
      ) : (
        <div aria-label="个性化关注公众号列表" className="wechat-account-grid">
          {memberships.map((membership) => {
            const confirming = confirmingSourceId === membership.source.sourceId;
            return (
              <article className="wechat-account-card is-selected wechat-personalized-account-card" key={membership.source.sourceId}>
                <span aria-hidden="true" className="wechat-account-avatar">
                  {membership.source.displayName.slice(0, 1)}
                </span>
                <div className="wechat-account-info">
                  <strong>{membership.source.displayName}</strong>
                  <small>
                    {sourceStateLabel(membership.source.state)}
                    {membership.origin === "userLink" ? " · 通过文章链接添加" : " · 系统预设"}
                  </small>
                </div>
                {confirming ? (
                  <div className="wechat-self-subscriptions-confirmation">
                    <button className="wechat-subscription-toggle" disabled={busy} onClick={() => setConfirmingSourceId(null)} type="button">
                      保留
                    </button>
                    <button
                      className="wechat-subscription-toggle danger"
                      disabled={busy}
                      onClick={() => void unsubscribe(membership.source.sourceId)}
                      type="button"
                    >
                      {busy ? "取消中…" : "确认取消"}
                    </button>
                  </div>
                ) : (
                  <button
                    aria-label={`取消关注 ${membership.source.displayName}`}
                    className="wechat-subscription-toggle is-selected"
                    disabled={busy || confirmingSourceId !== null}
                    onClick={() => setConfirmingSourceId(membership.source.sourceId)}
                    type="button"
                  >
                    取消关注
                  </button>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function sourceStateLabel(state: WechatHubMembershipResource["source"]["state"]): string {
  switch (state) {
    case "provisioning": return "准备中";
    case "active": return "更新正常";
    case "dormant": return "暂停更新";
    case "failed": return "更新失败";
    case "quarantined": return "等待处理";
  }
}
