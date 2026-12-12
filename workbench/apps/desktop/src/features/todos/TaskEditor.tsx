import { useMemo, useState } from "react";
import type {
  TodoItemResource,
  TodoPriority,
} from "../../local-backend/contracts";
import { toLocalInputValue, normalizeTags } from "./todo-presentation";

export type TaskDraft = {
  title: string;
  notes: string;
  project: string;
  tags: string[];
  parentTodoId: string;
  start: string;
  end: string;
  due: string;
  priority: TodoPriority;
  allDay: boolean;
};

export function TaskEditor({
  initialStart,
  item,
  items,
  onCancel,
  onDelete,
  onSave,
  onToggle,
}: {
  initialStart?: string;
  item?: TodoItemResource;
  items: TodoItemResource[];
  onCancel(): void;
  onDelete?(trigger: HTMLButtonElement): void;
  onSave(draft: TaskDraft): Promise<boolean> | boolean;
  onToggle?(): void;
}) {
  const [title, setTitle] = useState(item?.title ?? "");
  const [notes, setNotes] = useState(item?.notes ?? "");
  const [project, setProject] = useState(item?.project ?? "");
  const [tagInput, setTagInput] = useState(item?.tags.join(", ") ?? "");
  const [parentTodoId, setParentTodoId] = useState(item?.parentTodoId ?? "");
  const [start, setStart] = useState(
    item?.startAt
      ? toLocalInputValue(new Date(item.startAt))
      : (initialStart ?? ""),
  );
  const [end, setEnd] = useState(
    item?.endAt ? toLocalInputValue(new Date(item.endAt)) : "",
  );
  const [due, setDue] = useState(
    item?.dueAt ? toLocalInputValue(new Date(item.dueAt)) : "",
  );
  const [priority, setPriority] = useState<TodoPriority>(
    item?.priority ?? "medium",
  );
  const [allDay, setAllDay] = useState(item?.allDay ?? false);
  const [validation, setValidation] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const projectOptions = useMemo(
    () =>
      [
        ...new Set(
          items.flatMap((candidate) =>
            candidate.project ? [candidate.project] : [],
          ),
        ),
      ].sort(),
    [items],
  );
  const parentOptions = useMemo(() => {
    const itemHasChildren = item
      ? items.some((candidate) => candidate.parentTodoId === item.id)
      : false;
    return items.filter(
      (candidate) =>
        candidate.id !== item?.id &&
        !candidate.parentTodoId &&
        (!candidate.completed || candidate.id === item?.parentTodoId) &&
        !itemHasChildren,
    );
  }, [item, items]);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim() || saving) return;
    if (start && end && new Date(end).getTime() < new Date(start).getTime()) {
      setValidation("计划结束不能早于计划开始。");
      return;
    }
    setValidation(null);
    setSaving(true);
    try {
      await onSave({
        title: title.trim(),
        notes: notes.trim(),
        project: project.trim(),
        tags: normalizeTags(tagInput),
        parentTodoId,
        start,
        end,
        due,
        priority,
        allDay,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="todo-task-editor" onSubmit={submit}>
      {item && onToggle ? (
        <button
          aria-pressed={item.completed}
          className="todo-detail-completion"
          onClick={onToggle}
          type="button"
        >
          {item.completed ? "恢复任务" : "标记完成"}
        </button>
      ) : null}
      <label>
        任务名称
        <input
          autoFocus
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="例如：准备产品评审"
          value={title}
        />
      </label>
      <label>
        任务备注
        <textarea
          maxLength={2_000}
          onChange={(event) => setNotes(event.target.value)}
          placeholder="补充背景、地点或需要准备的材料"
          value={notes}
        />
      </label>
      <div className="todo-editor-date-grid">
        <label>
          项目
          <input
            list="todo-project-options"
            maxLength={100}
            onChange={(event) => setProject(event.target.value)}
            placeholder="例如：产品发布"
            value={project}
          />
        </label>
        <label>
          标签
          <input
            maxLength={1_000}
            onChange={(event) => setTagInput(event.target.value)}
            placeholder="用逗号分隔"
            value={tagInput}
          />
        </label>
      </div>
      <datalist id="todo-project-options">
        {projectOptions.map((option) => (
          <option key={option} value={option} />
        ))}
      </datalist>
      <label>
        父任务
        <select
          onChange={(event) => setParentTodoId(event.target.value)}
          value={parentTodoId}
        >
          <option value="">无（顶级任务）</option>
          {parentOptions.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </select>
      </label>
      <div className="todo-editor-date-grid">
        <label>
          计划开始
          <input
            onChange={(event) => setStart(event.target.value)}
            type="datetime-local"
            value={start}
          />
        </label>
        <label>
          计划结束
          <input
            onChange={(event) => setEnd(event.target.value)}
            type="datetime-local"
            value={end}
          />
        </label>
      </div>
      <label>
        截止时间
        <input
          onChange={(event) => setDue(event.target.value)}
          type="datetime-local"
          value={due}
        />
      </label>
      <label>
        优先级
        <select
          onChange={(event) => setPriority(event.target.value as TodoPriority)}
          value={priority}
        >
          <option value="low">低</option>
          <option value="medium">中</option>
          <option value="high">高</option>
        </select>
      </label>
      <label className="todo-editor-checkbox">
        <input
          checked={allDay}
          onChange={(event) => setAllDay(event.target.checked)}
          type="checkbox"
        />
        全天任务
      </label>
      {validation ? (
        <p className="todo-editor-validation" role="alert">
          {validation}
        </p>
      ) : null}
      <footer>
        {item && onDelete ? (
          <button
            className="todo-editor-delete"
            disabled={saving}
            onClick={(event) => onDelete(event.currentTarget)}
            type="button"
          >
            删除任务
          </button>
        ) : null}
        <button disabled={saving} onClick={onCancel} type="button">
          取消
        </button>
        <button disabled={!title.trim() || saving} type="submit">
          {item ? "保存" : "创建任务"}
        </button>
      </footer>
    </form>
  );
}
