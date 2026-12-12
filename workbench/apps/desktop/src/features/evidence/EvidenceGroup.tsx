import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Files } from "lucide-react";
import { EvidenceCard } from "./EvidenceCard";
import { EvidenceLink } from "./EvidenceLink";
import type { EvidenceReference } from "./evidence-reference";
import type { EvidenceReviewStatus } from "./evidence-review";
import { groupEvidenceSources } from "./evidence-groups";
import "./EvidenceGroup.css";
import { getEvidenceHost } from "../../platform/evidence-host";

export function EvidenceGroup({
  references,
  threadId,
  ready,
  unavailable,
  onOpenFilePath,
}: {
  references: EvidenceReference[];
  threadId: string;
  ready: boolean;
  unavailable: boolean;
  onOpenFilePath?: (path: string) => unknown;
}) {
  const identity = JSON.stringify(references);
  const groups = useMemo(() => groupEvidenceSources(references), [identity]);
  const [expanded, setExpanded] = useState(false);
  const scope = JSON.stringify([threadId, identity, ready, unavailable]);
  const [retainedScope, setRetainedScope] = useState<string | null>(null);
  const [reviews, setReviews] = useState<
    Record<string, EvidenceReviewStatus | null>
  >({});
  const host = getEvidenceHost();
  useEffect(() => {
    let active = true;
    setReviews({});
    setExpanded(false);
    setRetainedScope(null);
    if (ready && !unavailable && host?.status) {
      for (const group of groups) {
        const source = group.citations[0].source;
        if (source.type !== "artifact") continue;
        // Review belongs to the file snapshot. Twenty citations of one file
        // require one status request, including while this section is folded.
        void host
          .status(threadId, {
            version: 1,
            path: source.path,
            digest: source.digest,
          })
          .then((status) => {
            if (
              status.digest !== source.digest ||
              status.review.digest !== source.digest
            )
              throw new Error("Evidence review identity mismatch");
            if (active)
              setReviews((current) => ({ ...current, [group.key]: status }));
          })
          .catch(() => {
            if (active)
              setReviews((current) => ({ ...current, [group.key]: null }));
          });
      }
    }
    return () => {
      active = false;
    };
  }, [threadId, groups, ready, unavailable, host?.status]);
  const artifacts = groups.filter(
    (group) => group.citations[0].source.type === "artifact",
  );
  const known = artifacts.filter((group) => reviews[group.key]);
  const reviewed = known.filter(
    (group) => reviews[group.key]?.review.reviewed,
  ).length;
  const progress = unavailable
    ? "本轮快照不可用"
    : !ready
      ? "完成后可核对"
      : !artifacts.length
        ? "网页来源"
        : !host?.status
          ? "核对状态未知"
          : known.length === artifacts.length
            ? `已人工核对 ${reviewed}/${artifacts.length}`
            : artifacts.some((group) => reviews[group.key] === null)
              ? `已核对 ${reviewed} · 部分状态未知`
              : "读取核对状态…";
  return (
    <section className="evidence-group" aria-label="引用来源">
      <button
        className="evidence-group__toggle"
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded) setRetainedScope(scope);
          setExpanded((value) => !value);
        }}
      >
        <ChevronRight
          size={15}
          className={expanded ? "is-expanded" : undefined}
          aria-hidden="true"
        />
        <Files size={15} aria-hidden="true" />
        <span>
          来源 {groups.length} 份 · {references.length} 处引用
        </span>
        <span className="evidence-group__hint">展开查看依据</span>
        <small>{progress}</small>
      </button>
      {retainedScope === scope ? (
        // Keep an in-flight review alive when this same section is folded.
        // A changed task/source scope unmounts it and still ignores late results.
        <div className="evidence-group__content" hidden={!expanded}>
          {groups.map((group) => {
            const first = group.citations[0];
            const source = first.source;
            const title =
              source.type === "artifact"
                ? source.path.split("/").at(-1)!
                : new URL(source.url).hostname;
            const status = reviews[group.key];
            return (
              <section
                className="evidence-group__file"
                key={group.key}
                aria-label={`来源文件 ${title}`}
              >
                {source.type === "artifact" &&
                ready &&
                host?.status &&
                status === undefined ? (
                  <p role="status">正在读取 {title} 的核对状态…</p>
                ) : (
                  <EvidenceCard
                    evidence={{ ...first, title, quote: undefined }}
                    threadId={threadId}
                    ready={ready && !unavailable}
                    onOpenFilePath={onOpenFilePath}
                    reviewState={status ?? null}
                    onReviewStatusChange={(value) =>
                      setReviews((current) => ({
                        ...current,
                        [group.key]: value,
                      }))
                    }
                  />
                )}
                <ol className="evidence-group__citations">
                  {group.citations.map((evidence, index) => (
                    <li key={index}>
                      <EvidenceLink
                        evidence={evidence}
                        href={`cata-evidence:${encodeURIComponent(JSON.stringify(evidence))}`}
                        threadId={threadId}
                        ready={ready}
                        unavailable={unavailable}
                        onOpenFilePath={onOpenFilePath}
                      >
                        {evidence.title}{" "}
                        <span className="evidence-group__locator">
                          {locator(evidence)}
                        </span>
                      </EvidenceLink>
                      {evidence.quote ? (
                        <span
                          className="evidence-group__quote"
                          title={evidence.quote}
                        >
                          {evidence.quote}
                        </span>
                      ) : null}
                      {[evidence.period, evidence.unit, evidence.currency].some(
                        Boolean,
                      ) ? (
                        <small className="evidence-group__locator">
                          {[evidence.period, evidence.unit, evidence.currency]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function locator(evidence: EvidenceReference): string {
  if (evidence.calculation) return " · 计算过程与原始输入";
  const source = evidence.source;
  if (source.type !== "artifact") return "";
  if (source.page) return ` · 第 ${source.page} 页`;
  if (source.table)
    return ` · ${source.table.sheet ? `${source.table.sheet} · ` : ""}第 ${source.table.row} 行${source.table.column ? `第 ${source.table.column} 列` : ""}`;
  return "";
}
