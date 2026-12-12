import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { EvidenceReference } from "./evidence-reference";
import { resolveEvidencePreview } from "./evidence-source";
import "./EvidenceLink.css";
import { getEvidenceHost } from "../../platform/evidence-host";

export function EvidenceLink({
  evidence,
  href,
  children,
  threadId,
  ready,
  unavailable = false,
  onOpenFilePath,
}: {
  evidence: EvidenceReference;
  href: string;
  children?: ReactNode;
  threadId?: string;
  ready: boolean;
  unavailable?: boolean;
  onOpenFilePath?: (path: string) => unknown;
}) {
  const [state, setState] = useState<"idle" | "busy" | "failed" | "older">(
    "idle",
  );
  const generation = useRef(0);
  const statusId = useId();
  const host = getEvidenceHost();
  useEffect(() => {
    generation.current += 1;
    setState("idle");
    return () => {
      generation.current += 1;
    };
  }, [href, threadId, ready, unavailable, host]);
  if (evidence.source.type === "web")
    return (
      <a
        href={evidence.source.url}
        data-inapp-link="true"
        target="_blank"
        rel="noopener noreferrer"
        title={`来源：${evidence.title}`}
      >
        {children}
      </a>
    );
  const disabled =
    !ready ||
    unavailable ||
    !threadId ||
    !host ||
    !onOpenFilePath ||
    state === "busy";
  const status = unavailable
    ? "来源快照不可用"
    : !ready
      ? "待任务完成后定位"
      : !threadId || !host || !onOpenFilePath
        ? "来源预览暂不可用"
        : state === "busy"
          ? "正在定位…"
          : state === "failed"
            ? "来源快照不可用，点击重试"
            : state === "older"
              ? "已打开引用时的旧快照"
              : undefined;
  const location = evidence.calculation
    ? " · 查看计算与输入来源"
    : evidence.source.page
      ? ` · 第 ${evidence.source.page} 页`
      : evidence.source.table
        ? ` · ${evidence.source.table.sheet ? `${evidence.source.table.sheet} · ` : ""}第 ${evidence.source.table.row} 行${evidence.source.table.column ? `第 ${evidence.source.table.column} 列` : ""}`
        : " · 整文件引用，未提供定位";
  async function open() {
    if (disabled || !threadId || !onOpenFilePath) return;
    const current = generation.current;
    setState("busy");
    try {
      const resolved = await resolveEvidencePreview(evidence, threadId);
      if (current !== generation.current) return;
      await onOpenFilePath(resolved.path);
      if (current === generation.current)
        setState(resolved.source.hasNewerVersion ? "older" : "idle");
    } catch {
      if (current === generation.current) setState("failed");
    }
  }
  return (
    <>
      <a
        className="evidence-number-link"
        href={href}
        aria-disabled={disabled || undefined}
        aria-busy={state === "busy" || undefined}
        aria-describedby={status ? statusId : undefined}
        title={`查看来源：${evidence.title}${location}${status ? ` · ${status}` : ""}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void open();
        }}
      >
        {children}
        <span className="evidence-number-link__badge" aria-hidden="true">
          {evidence.calculation ? "计算" : "来源"}
        </span>
      </a>
      {status ? (
        <span
          id={statusId}
          role="status"
          className={`evidence-number-link__status${state === "idle" ? " is-hidden" : ""}`}
        >
          {status}
        </span>
      ) : null}
    </>
  );
}
