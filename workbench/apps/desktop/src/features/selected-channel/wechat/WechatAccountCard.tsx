import { memo } from "react";

import type { WechatAccountResource, WechatCategoryResource } from "../../../local-backend/selected-channel/wechat";
import { WechatAccountAvatar } from "./WechatAccountAvatar";
import { WechatAccountMoveMenu } from "./WechatAccountMoveMenu";

interface WechatAccountCardProps {
  account: WechatAccountResource;
  clearRecentlyMoved: (accountId: string) => void;
  loadAvatar: (accountId: string) => Promise<string>;
  locked: boolean;
  management: boolean;
  membershipPending: boolean;
  moveAccount: (accountId: string, categoryId: string) => Promise<boolean>;
  moveTargets: WechatCategoryResource[];
  recentlyMoved: boolean;
  requestCancelAccount: (accountId: string) => void;
  subscribeCatalogAccount: (accountId: string) => Promise<boolean>;
}

function WechatAccountCardView({
  account,
  clearRecentlyMoved,
  loadAvatar,
  locked,
  management,
  membershipPending,
  moveAccount,
  moveTargets,
  recentlyMoved,
  requestCancelAccount,
  subscribeCatalogAccount,
}: WechatAccountCardProps) {
  return (
    <article
      className={`wechat-account-card${account.subscribed ? " is-selected" : ""}${recentlyMoved ? " is-recently-moved" : ""}`}
      onAnimationEnd={() => {
        clearRecentlyMoved(account.accountId);
      }}
    >
      <WechatAccountAvatar
        available={account.avatarAvailable}
        discoverMissing
        load={loadAvatar}
        nickname={account.nickname}
        resourceKey={account.accountId}
      />
      <div className="wechat-account-info">
        <strong>{account.nickname}</strong>
        {account.alias ? <small>{account.alias}</small> : null}
      </div>
      {!management ? null : (
        <div className="wechat-account-card-actions">
          <WechatAccountMoveMenu
            accountNickname={account.nickname}
            disabled={locked || membershipPending}
            move={(categoryId) => moveAccount(account.accountId, categoryId)}
            targets={moveTargets}
          />
          {account.subscribed ? (
            <button
              aria-label={`取消订阅 ${account.nickname}`}
              className="wechat-subscription-toggle is-selected"
              disabled={locked || membershipPending}
              onClick={() => requestCancelAccount(account.accountId)}
              type="button"
            >已选择</button>
          ) : (
            <button
              aria-label={`${hasHistory(account) ? "恢复订阅" : "添加订阅"} ${account.nickname}`}
              className="wechat-subscription-toggle"
              disabled={locked || membershipPending}
              onClick={() => void subscribeCatalogAccount(account.accountId)}
              type="button"
            >{membershipPending ? "添加中…" : hasHistory(account) ? "恢复" : "添加"}</button>
          )}
        </div>
      )}
    </article>
  );
}

export const WechatAccountCard = memo(WechatAccountCardView);

function hasHistory(account: WechatAccountResource): boolean {
  return account.lastUpdateAttemptAtMs !== null || account.lastUpdateSuccessAtMs !== null;
}
