import { CheckCircle2, CircleAlert, X } from "lucide-react";
import { useEffect, useEffectEvent } from "react";

import type { WechatSubscriptionNotificationResource } from "../../../local-backend/selected-channel/wechat";

import { recordProductTelemetry } from "../../../platform/product-telemetry";
import { WechatSubscriptionError } from "./WechatArticleLinkSubscription";

export function WechatSubscriptionNotifications({
  notifications,
  onDismissToast,
  onMarkSeen,
  toast,
}: {
  notifications: readonly WechatSubscriptionNotificationResource[];
  onDismissToast?: () => void;
  onMarkSeen: (notificationId: string) => Promise<unknown> | unknown;
  toast: WechatSubscriptionNotificationResource | null;
}) {
  const recordDismissed = () => {
    recordProductTelemetry({
      eventId: `wechat-notification-dismissed:${toast?.notificationId ?? crypto.randomUUID()}`,
      module: "selected_channel",
      action: "notification_dismissed",
      success: true,
    });
  };
  const toastId = toast?.notificationId;
  const toastEventType = toast?.eventType;
  const dismissToast = useEffectEvent(() => onDismissToast?.());
  useEffect(() => {
    if (!toastId || toastEventType !== "subscription_succeeded") return;
    const timer = window.setTimeout(() => dismissToast(), 5_000);
    return () => window.clearTimeout(timer);
  }, [toastId, toastEventType]);

  return (
    <>
      {toast ? (
        <aside
          aria-label="公众号订阅通知"
          className={`wechat-subscription-toast ${toast.eventType === "subscription_succeeded" ? "success" : "failure"}`}
          role="status"
        >
          {toast.eventType === "subscription_succeeded"
            ? <CheckCircle2 aria-hidden="true" size={20} />
            : <CircleAlert aria-hidden="true" size={20} />}
          <div>
            <NotificationContent key={toast.notificationId} notification={toast} />
          </div>
          <button aria-label="关闭公众号订阅通知" onClick={() => { recordDismissed(); onDismissToast?.(); }} type="button">
            <X aria-hidden="true" size={16} />
          </button>
        </aside>
      ) : null}
      {notifications.length > 0 ? (
        <section aria-labelledby="wechat-subscription-inbox-title" className="wechat-subscription-inbox">
          <h3 id="wechat-subscription-inbox-title">订阅通知</h3>
          <div>
            {notifications.map((notification) => (
              <article
                className={notification.seenAtMs === null ? "unread" : "read"}
                key={notification.notificationId}
              >
                <div>
                  <NotificationContent notification={notification} />
                </div>
                {notification.seenAtMs === null ? (
                  <button
                    className="secondary-button compact"
                    onClick={() => {
                      void (async () => onMarkSeen(notification.notificationId))().catch(() => {});
                    }}
                    type="button"
                  >
                    标为已读
                  </button>
                ) : <span>已读</span>}
              </article>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}

function NotificationContent({ notification }: { notification: WechatSubscriptionNotificationResource }) {
  if (notification.eventType === "subscription_failed") {
    return <WechatSubscriptionError context="公众号订阅未完成" error={notification.error} />;
  }
  return <>
    <strong>{notification.title}</strong>
    <p>{notification.message}</p>
  </>;
}
