import { useEffect, useRef, useState } from "react";
import { BookOpen, ArrowUpRight, Check } from "lucide-react";
import type {
  EvidenceReviewStatus,
  EvidenceReviewWrite,
} from "./evidence-review";
import type { EvidenceReference } from "./evidence-reference";
import { resolveEvidencePreview } from "./evidence-source";
export {
  parseEvidenceReference,
  type EvidenceReference,
} from "./evidence-reference";
import "./EvidenceCard.css";
import { getEvidenceHost } from "../../platform/evidence-host";

export function EvidenceCard({
  evidence,
  threadId,
  ready,
  onOpenFilePath,
  reviewState,
  onReviewStatusChange,
}: {
  evidence: EvidenceReference;
  threadId: string;
  ready: boolean;
  onOpenFilePath?: (path: string) => unknown;
  reviewState?: EvidenceReviewStatus | null;
  onReviewStatusChange?: (status: EvidenceReviewStatus) => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const [reviewStatus, setReviewStatus] = useState<EvidenceReviewStatus>();
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<
    "conflict" | "unavailable" | null
  >(null);
  const pendingReview = useRef<EvidenceReviewWrite | null>(null);
  const generation = useRef(0);
  const identityKey = JSON.stringify(evidence);
  const host = getEvidenceHost();
  useEffect(() => {
    generation.current += 1;
    setBusy(false);
    setError(false);
    setReviewStatus(reviewState ?? undefined);
    setReviewError(reviewState === null && ready ? "unavailable" : null);
    setReviewBusy(false);
    pendingReview.current = null;
    if (
      reviewState === undefined &&
      ready &&
      evidence.source.type === "artifact" &&
      host?.status
    )
      void readReview();
    return () => {
      generation.current += 1;
    };
  }, [threadId, identityKey, ready, host?.status, reviewState]);
  async function readReview() {
    if (evidence.source.type !== "artifact" || !host?.status) return;
    const current = generation.current;
    setReviewBusy(true);
    setReviewError(null);
    try {
      const status = await host.status(threadId, {
        version: 1,
        path: evidence.source.path,
        digest: evidence.source.digest,
      });
      if (current !== generation.current) return;
      setReviewStatus(status);
      onReviewStatusChange?.(status);
      pendingReview.current = null;
    } catch {
      if (current === generation.current) setReviewError("unavailable");
    } finally {
      if (current === generation.current) setReviewBusy(false);
    }
  }
  async function markReviewed() {
    if (
      reviewBusy ||
      !reviewStatus ||
      evidence.source.type !== "artifact" ||
      !host?.setReviewed
    )
      return;
    const current = generation.current;
    const request = pendingReview.current ?? {
      requestId: crypto.randomUUID(),
      expectedRevision: reviewStatus.review.revision,
      reviewed: !reviewStatus.review.reviewed,
    };
    pendingReview.current = request;
    setReviewBusy(true);
    setReviewError(null);
    try {
      const status = await host.setReviewed(
        threadId,
        {
          version: 1,
          path: evidence.source.path,
          digest: evidence.source.digest,
        },
        request,
      );
      if (current !== generation.current) return;
      setReviewStatus(status);
      onReviewStatusChange?.(status);
      pendingReview.current = null;
    } catch (failure) {
      if (current === generation.current)
        setReviewError(
          failure instanceof Error &&
            failure.message.includes("evidence_review_conflict")
            ? "conflict"
            : "unavailable",
        );
    } finally {
      if (current === generation.current) setReviewBusy(false);
    }
  }
  async function open() {
    if (
      busy ||
      evidence.source.type !== "artifact" ||
      !getEvidenceHost() ||
      !onOpenFilePath
    )
      return;
    const current = generation.current;
    setBusy(true);
    setError(false);
    try {
      const { source, path } = await resolveEvidencePreview(evidence, threadId);
      if (current !== generation.current) return;
      setReviewStatus((previous) =>
        previous
          ? {
              ...previous,
              hasNewerVersion:
                source.hasNewerVersion ?? previous.hasNewerVersion,
              hasOtherVersions:
                source.hasOtherVersions ?? previous.hasOtherVersions,
            }
          : previous,
      );
      await onOpenFilePath(path);
    } catch {
      if (current === generation.current) setError(true);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  return (
    <aside className="evidence-card" aria-label={`来源：${evidence.title}`}>
      <div className="evidence-card__header">
        <BookOpen size={14} />
        <strong>{evidence.title}</strong>
        {evidence.source.type === "artifact" && evidence.source.page ? (
          <span>第 {evidence.source.page} 页</span>
        ) : null}
        {evidence.source.type === "artifact" && evidence.source.table ? (
          <span>
            {evidence.source.table.sheet
              ? `${evidence.source.table.sheet} · `
              : ""}
            第 {evidence.source.table.row} 行
            {evidence.source.table.column
              ? ` · 第 ${evidence.source.table.column} 列`
              : ""}
          </span>
        ) : null}
      </div>
      {evidence.quote ? <blockquote>{evidence.quote}</blockquote> : null}
      {reviewStatus?.hasNewerVersion ? (
        <p className="evidence-card__version">
          来源已有较新版本；此引用仍打开当时的快照。
        </p>
      ) : reviewStatus?.hasOtherVersions ? (
        <p className="evidence-card__version">
          存在其他来源快照，先后时间未确认；此引用保持原版本。
        </p>
      ) : null}
      <footer>
        <span>
          {[evidence.period, evidence.unit, evidence.currency]
            .filter(Boolean)
            .join(" · ") ||
            (evidence.source.type === "web"
              ? "网页来源，定位能力取决于原站"
              : "保留原始来源快照")}
        </span>
        {evidence.source.type === "web" ? (
          <a
            href={evidence.source.url}
            data-inapp-link="true"
            target="_blank"
            rel="noopener noreferrer"
          >
            查看来源
            <ArrowUpRight size={13} />
          </a>
        ) : (
          <button
            type="button"
            disabled={
              !ready ||
              busy ||
              !onOpenFilePath ||
              !getEvidenceHost()
            }
            onClick={() => void open()}
          >
            {busy ? "正在定位…" : "查看原文"}
            <ArrowUpRight size={13} />
          </button>
        )}
      </footer>
      {evidence.source.type === "artifact" &&
      host?.status &&
      host?.setReviewed ? (
        <div className="evidence-card__review">
          {reviewStatus ? (
            <button
              type="button"
              disabled={!ready || reviewBusy || reviewError !== null}
              aria-label={
                reviewStatus.review.reviewed ? "撤销人工核对" : "标记人工已核对"
              }
              onClick={() => void markReviewed()}
              title={
                reviewStatus.review.updatedAt
                  ? `人工操作保存于 ${new Date(reviewStatus.review.updatedAt).toLocaleString()}`
                  : undefined
              }
            >
              {reviewStatus.review.reviewed ? <Check size={13} /> : null}
              {reviewStatus.review.reviewed ? "已人工核对" : "标记已核对"}
            </button>
          ) : null}
          {reviewBusy ? (
            <span role="status">正在读取或保存核对状态…</span>
          ) : reviewError ? (
            <span role="status">
              {reviewError === "conflict"
                ? "核对状态已变化，请重新读取。"
                : "核对状态尚未确认。"}
              {pendingReview.current && reviewError !== "conflict" ? (
                <button type="button" onClick={() => void markReviewed()}>
                  重试保存
                </button>
              ) : null}
              <button type="button" onClick={() => void readReview()}>
                重新读取
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? <p role="status">原始快照暂不可用，未替换为其他版本。</p> : null}
    </aside>
  );
}
