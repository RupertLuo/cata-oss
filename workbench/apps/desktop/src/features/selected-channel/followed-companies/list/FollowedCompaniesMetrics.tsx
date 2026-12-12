import type { FollowedCompaniesOverviewResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import type { FollowedCompaniesRequestState } from "../../../../state/selected-channel/followed-companies/state";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";

const METRICS: Array<{
  key: keyof Pick<
    FollowedCompaniesOverviewResource,
    | "followedCompanyCount"
    | "latestRunEventCount"
    | "attentionEventCount"
    | "needsAttentionCompanyCount"
  >;
  label: string;
}> = [
  { key: "followedCompanyCount", label: "关注企业数" },
  { key: "latestRunEventCount", label: "本轮新增事件" },
  { key: "attentionEventCount", label: "需关注事件" },
  { key: "needsAttentionCompanyCount", label: "未更新或异常企业" },
];

export function FollowedCompaniesMetrics({
  overview,
  read,
}: {
  overview: FollowedCompaniesOverviewResource | null;
  read: FollowedCompaniesRequestState;
}) {
  return (
    <section aria-label="关注企业指标" className="followed-companies-metrics">
      {overview ? (
        <>
          {METRICS.map((metric) => (
            <div className="followed-companies-metric" key={metric.key}>
              <span>{metric.label}</span>
              <strong>{overview[metric.key]}</strong>
            </div>
          ))}
          {read.status === "loading" ? (
            <span className="followed-companies-metrics-note" role="status">正在刷新指标…</span>
          ) : null}
          {read.failure ? (
            <ErrorNotice compact context="指标刷新失败，当前显示上次数据" failure={read.failure} />
          ) : null}
        </>
      ) : (
        <div className="followed-companies-metrics-state">
          {read.status === "loading" ? <span role="status">正在读取指标…</span> : null}
          {read.failure ? (
            <ErrorNotice compact context="指标读取失败" failure={read.failure} />
          ) : null}
          {read.status !== "loading" && read.status !== "error" ? (
            <span>暂无指标数据</span>
          ) : null}
        </div>
      )}
    </section>
  );
}
