import { useMemo, useState, type FormEvent } from "react";

import {
  validWechatArticleLink,
  type WechatHubErrorResource,
  type WechatSubscriptionNotificationResource,
  type WechatSubscriptionOperationResource,
  type WechatSubscriptionQuotaResource,
} from "../../../local-backend/selected-channel/wechat";

import { normalizeAppFailure, type AppFailure } from "../../../presentation/customer-error";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";

export function WechatArticleLinkSubscription({
  busy,
  notifications = [],
  onSubmit,
  operations,
  quota,
}: {
  busy: boolean;
  notifications?: readonly WechatSubscriptionNotificationResource[];
  onSubmit: (articleUrl: string) => Promise<unknown> | unknown;
  operations: readonly WechatSubscriptionOperationResource[];
  quota: WechatSubscriptionQuotaResource | null;
}) {
  const [articleUrl, setArticleUrl] = useState("");
  const [invalid, setInvalid] = useState(false);
  const quotaFull = quota !== null && quota.used >= quota.limit;
  // Completion notifications can arrive before the operations refresh.
  const completedOperationIds = new Set(notifications
    .filter((notification) => notification.eventType === "subscription_succeeded")
    .map((notification) => notification.operationId));
  const visibleOperations = operations.filter((operation) => (
    operation.state !== "active" && operation.state !== "cancelled"
    && !completedOperationIds.has(operation.operationId)
  ));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const normalized = articleUrl.trim();
    if (!validWechatArticleLink(normalized)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    try {
      await onSubmit(normalized);
      setArticleUrl("");
    } catch {
      // The account-scoped controller owns and renders the sanitized durable failure.
    }
  };

  return (
    <section aria-labelledby="wechat-link-subscription-title" className="wechat-link-subscription">
      <div className="wechat-link-subscription-heading">
        <div>
          <h3 id="wechat-link-subscription-title">通过文章链接订阅</h3>
          <p>发送一篇公众号文章链接，我们会在后台识别并关注对应公众号。</p>
        </div>
        <span aria-label="自订阅公众号额度" className="wechat-link-subscription-quota">
          {quota ? `${quota.used} / ${quota.limit}` : "— / 20"}
        </span>
      </div>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="wechat-article-link">公众号文章链接</label>
        <div className="wechat-link-subscription-controls">
          <input
            aria-describedby={invalid ? "wechat-article-link-error" : undefined}
            disabled={busy || quotaFull}
            id="wechat-article-link"
            maxLength={8_192}
            onChange={(event) => {
              setArticleUrl(event.target.value);
              if (invalid) setInvalid(false);
            }}
            placeholder="https://mp.weixin.qq.com/s/..."
            type="url"
            value={articleUrl}
          />
          <button
            className="primary-button compact"
            disabled={busy || quotaFull || articleUrl.trim().length === 0}
            type="submit"
          >
            {busy ? "提交中…" : "订阅"}
          </button>
        </div>
        {invalid ? (
          <p className="wechat-link-subscription-error" id="wechat-article-link-error" role="alert">
            请粘贴以 https://mp.weixin.qq.com/s/ 开头的公众号文章链接。
          </p>
        ) : null}
        {quotaFull ? <p role="status">已达到个人自订阅公众号数量上限。</p> : null}
      </form>
      {visibleOperations.length > 0 ? (
        <div aria-label="公众号订阅处理状态" className="wechat-link-subscription-operations">
          {visibleOperations.map((operation) => (
            <article key={operation.operationId}>
              <strong>{operation.source?.displayName ?? (operation.state === "failed" ? "公众号订阅未完成" : "正在识别公众号")}</strong>
              {operation.state === "failed" ? (
                <WechatSubscriptionError error={operation.error} />
              ) : <span>{operationLabel(operation)}</span>}
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function operationLabel(operation: WechatSubscriptionOperationResource): string {
  switch (operation.state) {
    case "queued":
    case "resolving":
    case "following":
      return "已加入队列，通常需要 1–2 分钟；完成后会通知你。";
    case "active":
      return "关注成功";
    case "failed":
      return "公众号订阅未完成。";
    case "cancelled":
      return "已取消";
  }
}

/** Adapts the subscription-only wire error without exposing upstream copy. */
function wechatSubscriptionFailure(error: WechatHubErrorResource | null): AppFailure {
  const code = error?.code;
  return normalizeAppFailure({
    code: code === "wechat_subscription_quota_exceeded"
      ? code
      : code ? `wechat_subscription_${code}` : "wechat_subscription_failed",
    message: "公众号订阅未完成。",
    action: null,
    retryable: error?.retryable ?? null,
    status: null,
    diagnostic: error ? {
      source: "local-core",
      rawCode: error.code,
      rawMessage: error.message,
      rawAction: null,
    } : null,
  });
}

export function WechatSubscriptionError({ error, context }: {
  error: WechatHubErrorResource | null;
  context?: string;
}) {
  const code = error?.code;
  const message = error?.message;
  const retryable = error?.retryable;
  const failure = useMemo(() => wechatSubscriptionFailure(
    code !== undefined && message !== undefined && retryable !== undefined
      ? { code, message, retryable }
      : null,
  ), [code, message, retryable]);
  return <ErrorNotice compact context={context} failure={failure} />;
}
