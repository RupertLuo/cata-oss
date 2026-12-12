import { useConversationCard } from "../card-conversation/CardConversationContext";
import { todoCardContext } from "./card-context";
import { CalendarDays, CheckCheck, Plus, RotateCw } from "lucide-react";
import { useState } from "react";
import { LocalApiError } from "../../local-backend/local-api-error";
import { recordFailure } from "../../platform/error-diagnostics";
import type { TodoItemResource } from "../../local-backend/contracts";
import { describeAssistantResult } from "../todos/todo-presentation";
import { useTodoResource, type TodoCommands } from "../todos/useTodoResource";

export function newFeedTodo(title: string, notes: string | null = null): TodoItemResource {
  const now = new Date().toISOString();
  return { id: `todo-${crypto.randomUUID()}`, title, notes, completed: false, completedAt: null,
    project: null, tags: [], parentTodoId: null, priority: "medium", startAt: null, endAt: null,
    dueAt: null, allDay: false, createdAt: now, updatedAt: now };
}

export function HomeTodoPanel({ commands, onCountChange, readOnly = false, active = true }: { commands: TodoCommands; readOnly?: boolean; active?: boolean; onCountChange(count: number): void }) {
  const cardProps = useConversationCard();
  const { resource, resourceRef, failure, setFailure, acceptResource, refresh, enqueueMutation, persist } = useTodoResource(commands, onCountChange, active);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [assistantStatus, setAssistantStatus] = useState<string | null>(null);
  const submitAssistant = async () => {
    const text = draft?.trim();
    if (!text || busy || readOnly || !resource) return;
    setBusy(true);
    setFailure(null);
    setAssistantStatus("正在识别待办…");
    try {
      const input = {
        text,
        imageDataUrl: null,
        now: new Date().toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      };
      const result = await enqueueMutation(async () => {
        const current = resourceRef.current;
        if (!current) throw new Error("todos are not loaded");
        const next = await commands.aiCreateTodos({ expectedRevision: current.revision, ...input });
        acceptResource(next);
        return describeAssistantResult(current.items, next.items, "待办");
      });
      setDraft(null);
      setAssistantStatus(result);
    } catch (error) {
      recordFailure("todos.ai-create", error);
      setAssistantStatus(null);
      if (error instanceof LocalApiError && error.code === "todo_revision_conflict") {
        await refresh();
        setFailure("待办已更新，请重试添加。");
      } else {
        setFailure(error instanceof LocalApiError && error.code === "todo_request_invalid"
          ? "没有识别到明确待办，请补充时间或事项。"
          : "AI 助手暂时不可用，请检查 DeepSeek 连接后重试。");
      }
    } finally {
      setBusy(false);
    }
  };
  const pending = [...(resource?.items ?? [])].filter(t => !t.completed).sort((a, b) => (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999"));
  const visible = showAll ? pending : pending.slice(0, 4);
  return <section className="home-todos" aria-label="待办清单"><header><h2>待办 <span className="home-todo-count">{resource ? pending.length : "—"}</span></h2><div className="home-todo-actions"><button className="home-icon-button" aria-label="添加待办" title="AI 添加待办" disabled={!resource || busy || readOnly} onClick={() => { setAssistantStatus(null); setDraft(draft === null ? "" : null); }} type="button"><Plus size={15} /></button><button className="home-icon-button" aria-label="刷新待办" disabled={busy} onClick={() => void refresh()} type="button"><RotateCw size={14} /></button></div></header>
    {failure ? <p role="status" className="home-inline-error">{failure}</p> : !resource ? <p className="home-muted">正在读取待办…</p> : visible.length === 0 ? <div className="home-todo-empty"><CheckCheck size={18} /><span>暂无待办，留点时间给阅读</span></div> : <div className="home-todo-list">{visible.map(todo => <div {...cardProps(() => todoCardContext(todo))} className="home-todo" key={todo.id}><input type="checkbox" disabled={busy || readOnly} aria-label={`完成：${todo.title}`} onChange={() => { setBusy(true); void persist(items => items.map(t => t.id === todo.id ? { ...t, completed: true, completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } : t)).finally(() => setBusy(false)); }} /><div className="home-todo-copy"><span className="home-todo-title" title={todo.title}>{todo.title}</span>{(todo.dueAt || todo.project || todo.priority === "high") && <small>{todo.priority === "high" && <span className="home-todo-priority">优先</span>}{todo.dueAt && <span className={new Date(todo.dueAt).getTime() < Date.now() ? "is-overdue" : ""}><CalendarDays size={11} />{new Date(todo.dueAt).toLocaleDateString("zh-CN", {month:"numeric",day:"numeric"})}</span>}{todo.project && <span>{todo.project}</span>}</small>}</div></div>)}</div>}
    {pending.length > 4 && <button className="home-text-button home-todo-more" type="button" onClick={() => setShowAll(v=>!v)}>{showAll ? "收起清单" : `展开其余 ${pending.length - 4} 项`}</button>}
    {assistantStatus && <p role="status" className="home-muted">{assistantStatus}</p>}
    {draft !== null && <form onSubmit={e => { e.preventDefault(); void submitAssistant(); }}>
      <p className="home-muted">用自然语言描述，AI 自动识别事项和时间。</p>
      <input placeholder="如：明天录视频，再准备美签材料" aria-label="新待办内容" value={draft} maxLength={500} disabled={busy || readOnly} onChange={e => setDraft(e.target.value)} autoFocus />
      <button className="home-button" disabled={!resource || busy || readOnly || !draft.trim()} type="submit">{busy ? "正在识别…" : "AI 添加"}</button>
      <button className="home-text-button" disabled={busy} onClick={() => setDraft(null)} type="button">取消</button>
    </form>}
  </section>;
}
