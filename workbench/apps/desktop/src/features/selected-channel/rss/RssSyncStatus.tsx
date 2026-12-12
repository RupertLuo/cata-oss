import type {
  RssSourceResource,
  RssSyncStatusResource,
} from "../../../local-backend/selected-channel/rss/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";

export function RssSyncStatus({
  articleCount,
  loading,
  onRetry,
  sources = [],
  syncStatus,
}: {
  articleCount: number;
  loading: boolean;
  onRetry(): void;
  sources?: RssSourceResource[];
  syncStatus: RssSyncStatusResource;
}) {
  const retainedSource = sources.find((source) => source.lastFailure || source.lastErrorCode);
  if (loading && articleCount === 0 && syncStatus.status !== "running") {
    return <div className="rss-state-message is-running" role="status"><span>正在加载行业信息</span></div>;
  }
  if (syncStatus.status === "running") {
    return (
      <div className="rss-state-message is-running" role="status">
        <span>正在同步行业信息</span>
        {syncStatus.total > 0 ? <small>{syncStatus.completed} / {syncStatus.total}</small> : null}
      </div>
    );
  }
  if (syncStatus.status === "partial") {
    return (
      <div className="rss-state-message" role="status">
        <span>部分来源待重试，继续显示已保存文章。</span>
        {retainedSource ? (
          <ErrorNotice
            compact
            context={`${retainedSource.name} 同步失败`}
            failure={rssSourceFailure(retainedSource)}
          />
        ) : null}
      </div>
    );
  }
  if (syncStatus.status === "offline") {
    return <div className="rss-state-message" role="status">当前离线，继续显示已保存文章。</div>;
  }
  if (syncStatus.status === "failed") {
    return (
      <div className="rss-state-message is-error">
        <span>行业信息同步未完成，稍后会自动重试。</span>
        <ErrorNotice compact context="行业信息同步失败" failure={rssFailure(syncStatus)} />
      </div>
    );
  }
  if (syncStatus.status === "idle" && retainedSource) {
    return (
      <div className="rss-state-message" role="status">
        <span>上次来源同步失败，系统会自动重试。</span>
        <ErrorNotice
          compact
          context={`${retainedSource.name} 同步失败`}
          failure={rssSourceFailure(retainedSource)}
        />
      </div>
    );
  }
  if (articleCount === 0) {
    return (
      <div className="rss-empty-state">
        <strong>暂时没有行业信息</strong>
        <span>新文章会由系统自动同步到这里。</span>
      </div>
    );
  }
  return null;
}

function rssSourceFailure(source: RssSourceResource): AppFailure {
  if (source.lastFailure) {
    return {
      ...source.lastFailure,
      code: liveFailureCode(source.lastFailure.code, "rss_source_sync_failed"),
    };
  }
  return {
    status: null,
    code: liveFailureCode(source.lastErrorCode, "rss_source_sync_failed"),
    message: "该行业信息来源同步未完成。",
    action: "请检查来源状态，系统会稍后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function rssFailure(status: RssSyncStatusResource): AppFailure {
  if (status.failure) {
    return {
      ...status.failure,
      code: liveFailureCode(status.failure.code, "rss_sync_failed"),
    };
  }
  return {
    status: null,
    code: liveFailureCode(status.errorCode, "rss_sync_failed"),
    message: "行业信息同步未完成。",
    action: "请检查网络或来源状态后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function liveFailureCode(value: string | null | undefined, fallback: string): string {
  return value && value.length <= 64 && /^[A-Za-z0-9_]+$/u.test(value) ? value : fallback;
}
