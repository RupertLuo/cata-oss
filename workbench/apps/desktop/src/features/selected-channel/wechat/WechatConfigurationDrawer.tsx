// Boundary: Workbench Renderer subscription drawer; delegates persistence and refresh to Local Backend actions.

import { ChevronRight } from "lucide-react";
import { useRef } from "react";

import type {
  WechatCatalogResource,
  WechatHubMembershipResource,
  WechatSubscriptionOperationResource,
  WechatSubscriptionQuotaResource,
  WechatSubscriptionNotificationResource,
} from "../../../local-backend/selected-channel/wechat";
import type { AppFailure } from "../../../local-backend/app-failure";
import { CatalystDrawer } from "../../../ui/components/drawer/CatalystDrawer";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { WechatCatalogView } from "./WechatCatalogView";
import { WechatConfirmationDialogs } from "./WechatConfirmationDialogs";
import { WechatArticleLinkSubscription } from "./WechatArticleLinkSubscription";
import { WechatSubscriptionNotifications } from "./WechatSubscriptionNotifications";
import {
  type WechatConfigurationActions,
  type WechatConfigurationBusy,
  useWechatConfigurationController,
} from "./useWechatConfigurationController";

export type { WechatConfigurationActions, WechatConfigurationBusy } from "./useWechatConfigurationController";

export function WechatConfigurationDrawer({
  actions,
  busy,
  catalog,
  failure = null,
  failures = [],
  open,
  operations = [],
  memberships = [],
  quota = null,
  subscriptionBusy = false,
  notifications = [],
  selfSubscriptionEnabled = false,
}: {
  actions: WechatConfigurationActions;
  busy: WechatConfigurationBusy;
  catalog: WechatCatalogResource;
  failure?: AppFailure | null;
  failures?: ReadonlyArray<{ failure: AppFailure; key: string }>;
  open: boolean;
  operations?: readonly WechatSubscriptionOperationResource[];
  memberships?: readonly WechatHubMembershipResource[];
  quota?: WechatSubscriptionQuotaResource | null;
  subscriptionBusy?: boolean;
  notifications?: readonly WechatSubscriptionNotificationResource[];
  selfSubscriptionEnabled?: boolean;
}) {
  const controller = useWechatConfigurationController({ actions, busy, catalog, open });
  const drawerRef = useRef<HTMLDivElement>(null);
  if (!open) return null;
  return (
    <CatalystDrawer.Root
      onOpenChange={(nextOpen) => {
        if (nextOpen) return;
        controller.close();
      }}
      open={open}
    >
      <CatalystDrawer.Portal>
        <CatalystDrawer.Backdrop className="wechat-config-backdrop" />
        <CatalystDrawer.Viewport className="wechat-config-drawer-viewport">
          <CatalystDrawer.Popup
            className="wechat-config-drawer"
            initialFocus={controller.searchInputRef}
            ref={drawerRef}
          >
            <CatalystDrawer.Title className="catalyst-visually-hidden">
              订阅公众号
            </CatalystDrawer.Title>
            <header className="wechat-config-header">
              <div className="wechat-config-title">
                <button
                  aria-label="收起订阅公众号"
                  className="wechat-config-close wechat-config-collapse"
                  onClick={controller.close}
                  type="button"
                >
                  <ChevronRight aria-hidden="true" size={18} />
                </button>
                <h2>订阅公众号</h2>
              </div>
            </header>

            {selfSubscriptionEnabled ? (
              <>
                <WechatArticleLinkSubscription
                  busy={subscriptionBusy}
                  notifications={notifications}
                  onSubmit={actions.onSubmitArticleLink}
                  operations={operations}
                  quota={quota}
                />
                <WechatSubscriptionNotifications
                  notifications={notifications}
                  onMarkSeen={actions.onMarkSubscriptionNotificationSeen}
                  toast={null}
                />
              </>
            ) : null}
            <WechatCatalogView
              catalog={catalog}
              controller={controller}
              memberships={memberships}
              onUnsubscribeHubSource={actions.onUnsubscribeHubSource}
              quota={quota}
              selfSubscriptionEnabled={selfSubscriptionEnabled}
              subscriptionBusy={subscriptionBusy}
            />
            {(failures.length > 0
              ? failures
              : failure ?? controller.localFailure
                ? [{ key: "local", failure: (failure ?? controller.localFailure)! }]
                : []
            ).map((entry) => (
              <ErrorNotice
                compact
                context="微信公众号配置操作失败"
                failure={entry.failure}
                key={entry.key}
              />
            ))}
            <WechatConfirmationDialogs
              controller={controller}
              portalContainer={drawerRef}
            />
          </CatalystDrawer.Popup>
        </CatalystDrawer.Viewport>
      </CatalystDrawer.Portal>
    </CatalystDrawer.Root>
  );
}
