import { ArrowLeft, CalendarClock, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { AutomationDefinition, AutomationDraft, AutomationRun } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import type { AutomationMutation } from "../../state/workbench-store";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { AutomationEditor } from "./AutomationEditor";
import { AutomationHistory } from "./AutomationHistory";
import { useAutomationListVirtualizer } from "./automation-list-virtualizer";
import "./automations.css";

type AutomationConfirmation =
  | {
      kind: "run";
      automationId: string;
      name: string;
    }
  | {
      kind: "delete";
      automationId: string;
      name: string;
      revision: number;
    }
  | {
      kind: "cancel";
      automationId: string;
      runId: string;
    };

export function AutomationsPage({
  definitions,
  definitionsCapped,
  definitionsHasMore,
  defaultDraft,
  failure,
  mutationById,
  onBack,
  onCancel,
  onCreate,
  onDelete,
  onLoadHistory,
  onLoadMore,
  onLoadMoreRuns,
  onOpenThread,
  onPause,
  onRefresh,
  onResume,
  onRun,
  onUpdate,
  order,
  refreshing,
  runsByDefinition,
  runsHasMoreByDefinition,
}: {
  definitions: Record<string, AutomationDefinition>;
  definitionsCapped: boolean;
  definitionsHasMore: boolean;
  defaultDraft: AutomationDraft;
  failure: AppFailure | null;
  mutationById: Record<string, AutomationMutation>;
  onBack: () => void;
  onCancel: (runId: string, automationId: string) => Promise<unknown> | unknown;
  onCreate: (draft: AutomationDraft) => Promise<unknown>;
  onDelete: (automationId: string, revision: number) => Promise<unknown> | unknown;
  onLoadHistory: (automationId: string) => Promise<unknown> | unknown;
  onLoadMore: () => Promise<unknown> | unknown;
  onLoadMoreRuns: (automationId: string) => Promise<unknown> | unknown;
  onOpenThread: (threadId: string) => void;
  onPause: (automationId: string, revision: number) => Promise<unknown> | unknown;
  onRefresh: () => Promise<unknown> | unknown;
  onResume: (automationId: string, revision: number) => Promise<unknown> | unknown;
  onRun: (automationId: string) => Promise<unknown> | unknown;
  onUpdate: (automationId: string, revision: number, draft: AutomationDraft) => Promise<unknown>;
  order: string[];
  refreshing: boolean;
  runsByDefinition: Record<string, AutomationRun[]>;
  runsHasMoreByDefinition: Record<string, boolean>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(order[0] ?? null);
  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [draft, setDraft] = useState<AutomationDraft>(defaultDraft);
  const [confirmation, setConfirmation] = useState<AutomationConfirmation | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const loadHistoryRef = useRef(onLoadHistory);
  loadHistoryRef.current = onLoadHistory;
  const selected = selectedId ? definitions[selectedId] : undefined;
  const virtualizer = useAutomationListVirtualizer({
    estimate: 66,
    keys: order,
    viewportRef: listRef,
  });
  useEffect(() => {
    if (selectedId && !definitions[selectedId]) setSelectedId(order[0] ?? null);
    else if (!selectedId && order[0]) setSelectedId(order[0]);
  }, [definitions, order, selectedId]);
  useEffect(() => {
    if (selectedId) void loadHistoryRef.current(selectedId);
  }, [selectedId]);
  const lastRun = useMemo(
    () => selected ? (runsByDefinition[selected.id]?.[0] ?? null) : null,
    [runsByDefinition, selected],
  );
  const closeEditor = () => {
    setEditing(null);
    window.setTimeout(() => openerRef.current?.focus(), 0);
  };
  const openEditor = (mode: "new" | string, button: HTMLButtonElement) => {
    openerRef.current = button;
    const definition = mode === "new" ? null : definitions[mode] ?? selected;
    if (mode !== "new" && !definition) return;
    setDraft(mode === "new" ? defaultDraft : definition!.draft);
    setEditing(mode);
  };
  return (
    <section aria-label="自动化" className="automations-page">
      <header className="automations-header">
        <button aria-label="返回对话" className="utility-button" onClick={onBack} type="button"><ArrowLeft aria-hidden="true" size={17} /></button>
        <div><h1>自动化</h1><p>按计划启动原生 Cata 对话，运行记录始终链接回对应对话。</p></div>
        <button disabled={refreshing} onClick={() => void onRefresh()} type="button"><RefreshCw aria-hidden="true" size={15} />{refreshing ? "刷新中…" : "刷新"}</button>
        <button aria-label="新建自动化" className="primary-button" onClick={(event) => openEditor("new", event.currentTarget)} type="button"><Plus aria-hidden="true" size={15} />新建</button>
      </header>
      {failure && !editing ? (
        <ErrorNotice compact context="自动化操作失败" failure={failure} />
      ) : null}
      <div className="automations-layout">
        <nav aria-label="自动化列表" className="automation-list" ref={listRef}>
          <div className="automation-virtual-list" style={{ height: virtualizer.total }}>
          {virtualizer.visible.map(({ index, key: id }) => {
            const item = definitions[id];
            if (!item) return null;
            return <button aria-current={selectedId === id ? "page" : undefined} aria-label={item.draft.name} key={id} onClick={() => setSelectedId(id)} ref={virtualizer.itemRef(id)} style={virtualizer.style(index)} type="button"><CalendarClock aria-hidden="true" size={16} /><span><strong>{item.draft.name}</strong><small>{item.paused ? "已暂停" : nextRunLabel(item.nextRunAtMs)}</small></span></button>;
          })}
          </div>
          {definitionsHasMore ? <button disabled={refreshing} onClick={() => void onLoadMore()} type="button">加载更早</button> : null}
          {definitionsCapped ? <button disabled={refreshing} onClick={() => void onRefresh()} type="button">回到最新</button> : null}
          {!refreshing && order.length === 0 ? <p className="automation-empty">还没有自动化。创建一个计划任务开始使用。</p> : null}
        </nav>
        {selected ? (
          <article aria-label={`${selected.draft.name}详情`} className="automation-detail" role="region">
            <header>
              <div><h2>{selected.draft.name}</h2><span className={`automation-definition-state ${selected.paused ? "is-paused" : "is-active"}`}>{selected.paused ? "已暂停" : "运行中"}</span></div>
              <div className="automation-detail-actions">
                <button aria-label="编辑自动化" disabled={Boolean(mutationById[selected.id])} onClick={(event) => openEditor(selected.id, event.currentTarget)} type="button"><Pencil aria-hidden="true" size={14} />编辑</button>
                <button disabled={Boolean(mutationById[selected.id])} onClick={() => void (selected.paused ? onResume(selected.id, selected.revision) : onPause(selected.id, selected.revision))} type="button">{selected.paused ? "恢复" : "暂停"}</button>
                <button aria-label="立即运行" disabled={Boolean(mutationById[selected.id])} onClick={() => setConfirmation({ kind: "run", automationId: selected.id, name: selected.draft.name })} type="button"><Play aria-hidden="true" size={14} />立即运行</button>
                <button aria-label="删除自动化" disabled={Boolean(mutationById[selected.id])} onClick={() => setConfirmation({ kind: "delete", automationId: selected.id, name: selected.draft.name, revision: selected.revision })} type="button"><Trash2 aria-hidden="true" size={14} />删除</button>
              </div>
            </header>
            <p className="automation-prompt">{selected.draft.prompt}</p>
            <dl className="automation-context">
              <div><dt>工作目录</dt><dd>{selected.draft.workspace}</dd></div>
              <div><dt>模型</dt><dd>{selected.draft.model.providerId} / {selected.draft.model.modelId}</dd></div>
              <div><dt>权限</dt><dd>{selected.draft.permissionProfileId}</dd></div>
              <div><dt>Skills</dt><dd>{selected.draft.privateSkills.length ? selected.draft.privateSkills.map((skill) => <code key={skill}>{skill}</code>) : "无"}</dd></div>
              <div><dt>计划</dt><dd>{scheduleLabel(selected.draft)}</dd></div>
              <div><dt>下次运行</dt><dd>{nextRunLabel(selected.nextRunAtMs)}</dd></div>
              {lastRun ? <div><dt>最近结果</dt><dd>{runStateLabel(lastRun.state)}</dd></div> : null}
            </dl>
            <AutomationHistory busy={Boolean(mutationById[selected.id])} hasMore={runsHasMoreByDefinition[selected.id] ?? false} onCancel={(run) => setConfirmation({ kind: "cancel", automationId: selected.id, runId: run.id })} onLoadMore={() => onLoadMoreRuns(selected.id)} onOpenThread={onOpenThread} runs={runsByDefinition[selected.id] ?? []} />
          </article>
        ) : <div className="automation-detail-empty"><CalendarClock aria-hidden="true" size={28} /><p>选择或创建一个自动化。</p></div>}
      </div>
      {editing ? <AutomationEditor draft={draft} failure={failure} mode={editing === "new" ? "create" : "edit"} onCancel={closeEditor} onChange={setDraft} onSubmit={async (value) => { if (editing === "new") await onCreate(value); else { const definition = definitions[editing] ?? (selected?.id === editing ? selected : undefined); if (!definition) return; await onUpdate(editing, definition.revision, value); } closeEditor(); }} saving={Boolean(mutationById[editing])} /> : null}
      {confirmation ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open) setConfirmation(null);
          }}
          open
        >
          <CatalystAlertDialog.Portal>
            <CatalystAlertDialog.Viewport className="dialog-backdrop">
              <CatalystAlertDialog.Popup className="thread-action-dialog">
                <CatalystAlertDialog.Title>
                  {confirmation.kind === "run"
                    ? `立即运行“${confirmation.name}”？`
                    : confirmation.kind === "delete"
                      ? `删除自动化“${confirmation.name}”？`
                      : "取消本次运行？"}
                </CatalystAlertDialog.Title>
                <CatalystAlertDialog.Description>
                  {confirmation.kind === "run"
                    ? "立即运行会创建一个新的 Cata 对话。确定继续吗？"
                    : confirmation.kind === "delete"
                      ? "删除该自动化及其调度定义？运行产生的对话会保留。"
                      : "已开始的 Cata Turn 会被中断。"}
                </CatalystAlertDialog.Description>
                <div className="dialog-actions">
                  <button
                    className="secondary-button"
                    onClick={() => setConfirmation(null)}
                    type="button"
                  >
                    取消
                  </button>
                  <button
                    className="primary-button"
                    onClick={() => {
                      const action = confirmation;
                      setConfirmation(null);
                      if (action.kind === "run") void onRun(action.automationId);
                      else if (action.kind === "delete") {
                        void onDelete(action.automationId, action.revision);
                      } else {
                        void onCancel(action.runId, action.automationId);
                      }
                    }}
                    type="button"
                  >
                    {confirmation.kind === "run"
                      ? "立即运行"
                      : confirmation.kind === "delete"
                        ? "删除自动化"
                        : "取消运行"}
                  </button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}
    </section>
  );
}

function nextRunLabel(value: number | null): string {
  return value === null ? "没有待执行计划" : new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(value);
}

function scheduleLabel(draft: AutomationDraft): string {
  return draft.schedule.kind === "once" ? `单次 · ${draft.schedule.at}` : `${draft.schedule.expression} · ${draft.schedule.timezone}`;
}

function runStateLabel(state: AutomationRun["state"]): string {
  return state === "attentionRequired" ? "需要处理" : { queued: "等待中", claimed: "已领取", running: "运行中", reconcileRequired: "需核验", completed: "已完成", failed: "需处理", interrupted: "已中断" }[state];
}
