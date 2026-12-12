import { useRef } from "react";
import type { AutomationRun } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { useAutomationListVirtualizer } from "./automation-list-virtualizer";

export function AutomationHistory({
  busy,
  hasMore,
  onCancel,
  onLoadMore,
  onOpenThread,
  runs,
}: {
  busy: boolean;
  hasMore: boolean;
  onCancel: (run: AutomationRun) => void;
  onLoadMore: () => Promise<unknown> | unknown;
  onOpenThread: (threadId: string) => void;
  runs: AutomationRun[];
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useAutomationListVirtualizer({
    estimate: 76,
    keys: runs.map((run) => run.id),
    viewportRef,
  });
  return (
    <section aria-label="运行历史" className="automation-history">
      <h3>运行历史</h3>
      {runs.length === 0 ? <p className="automation-empty">还没有运行记录。</p> : (
        <div className="automation-history-viewport" ref={viewportRef}>
          <ol className="automation-history-content" style={{ height: virtualizer.total }}>
            {virtualizer.visible.map(({ index, key }) => {
              const run = runs[index];
              return (
                <li key={key} ref={virtualizer.itemRef(key)} style={virtualizer.style(index)}>
                  <div>
                    <span className={`automation-run-state is-${run.state}`}>{stateLabel(run.state)}</span>
                    <time dateTime={new Date(run.scheduledForMs).toISOString()}>{formatDate(run.scheduledForMs)}</time>
                  </div>
                  {run.state === "reconcileRequired" ? (
                    <p>结果尚未确认，正在查询原运行状态，不会自动重新执行。</p>
                  ) : run.turnId && (run.state === "failed" || run.state === "interrupted" || run.state === "attentionRequired") ? (
                    <p>本次运行已开始，可能已有部分结果。请打开原对话核验后处理。</p>
                  ) : null}
                  {run.errorCode ? (
                    <ErrorNotice compact context="自动化运行失败" failure={automationRunFailure(run)} />
                  ) : null}
                  <div className="automation-history-actions">
                    {run.threadId ? <button onClick={() => onOpenThread(run.threadId!)} type="button">打开原对话</button> : null}
                    {isCancelable(run) ? <button disabled={busy} onClick={() => onCancel(run)} type="button">取消运行</button> : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {hasMore ? <button disabled={busy} onClick={() => void onLoadMore()} type="button">加载更多运行</button> : null}
    </section>
  );
}

function automationRunFailure(run: AutomationRun): AppFailure {
  return run.failure ?? {
    status: null,
    code: run.errorCode || "automation_run_failed",
    message: "自动化运行未完成。",
    action: "请检查运行状态；如有原对话，请先核验已有结果。",
    retryable: null,
    diagnostic: null,
  };
}

function isCancelable(run: AutomationRun): boolean {
  return run.state === "queued" || run.state === "claimed" || run.state === "running";
}

function stateLabel(state: AutomationRun["state"]): string {
  return {
    queued: "等待中",
    claimed: "已领取",
    running: "运行中",
    reconcileRequired: "需核验",
    completed: "已完成",
    failed: "需处理",
    interrupted: "已中断",
    attentionRequired: "需要处理",
  }[state];
}

function formatDate(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(value);
}
