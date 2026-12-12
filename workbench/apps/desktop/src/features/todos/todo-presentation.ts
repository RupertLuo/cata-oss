import type { DatesSetArg } from "@fullcalendar/core";
import type {
  TodoItemResource,
  TodoPriority,
} from "../../local-backend/contracts";

export type ActiveTaskFilter =
  "all" | "today" | "upcoming" | "overdue" | "unscheduled";
export type CompletedTaskFilter = "all" | "today" | "week";
export type TodoPanelMode =
  "closed" | "new" | "detail" | "unscheduled" | "assistant";
export type TodoUndo = {
  id: string;
  restore: Pick<
    TodoItemResource,
    "allDay" | "completed" | "completedAt" | "endAt" | "startAt"
  >;
};

export function groupTodos(items: TodoItemResource[]) {
  const now = new Date();
  const today = startOfDay(now);
  const tomorrow = addDays(today, 1);
  const buckets = new Map<
    string,
    { items: TodoItemResource[]; rank: number; sortAt: number }
  >();
  for (const item of items) {
    const start = item.startAt ? new Date(item.startAt) : null;
    const due = item.dueAt ? new Date(item.dueAt) : null;
    const day = start ? startOfDay(start) : null;
    const planPassed = Boolean(
      start && day && (day < today || (!item.allDay && start < now)),
    );
    let bucket: { label: string; rank: number; sortAt: number };
    if (due && due < now) bucket = { label: "逾期", rank: 0, sortAt: 0 };
    else if (planPassed) bucket = { label: "待重新安排", rank: 1, sortAt: 0 };
    else if (!start || !day) bucket = { label: "未安排", rank: 6, sortAt: 0 };
    else if (day.getTime() === today.getTime())
      bucket = { label: "今天", rank: 2, sortAt: 0 };
    else if (day.getTime() === tomorrow.getTime())
      bucket = { label: "明天", rank: 3, sortAt: 0 };
    else if (day < addDays(today, 7))
      bucket = {
        label: new Intl.DateTimeFormat("zh-CN", {
          weekday: "short",
          month: "long",
          day: "numeric",
        }).format(start),
        rank: 4,
        sortAt: day.getTime(),
      };
    else bucket = { label: "更晚", rank: 5, sortAt: 0 };
    const current = buckets.get(bucket.label) ?? {
      items: [],
      rank: bucket.rank,
      sortAt: bucket.sortAt,
    };
    current.items.push(item);
    buckets.set(bucket.label, current);
  }
  return [...buckets.entries()]
    .sort(
      ([, left], [, right]) =>
        left.rank - right.rank || left.sortAt - right.sortAt,
    )
    .map(([label, bucket]) => ({
      label,
      items: bucket.items.sort(compareTodos),
    }));
}

export function filterActiveTodos(
  items: TodoItemResource[],
  filter: ActiveTaskFilter,
) {
  if (filter === "all") return items;
  const today = startOfDay(new Date());
  const tomorrow = addDays(today, 1);
  return items.filter((item) => {
    const scheduledAt = item.startAt;
    if (filter === "unscheduled") return !item.startAt;
    if (filter === "overdue")
      return Boolean(item.dueAt && new Date(item.dueAt) < new Date());
    if (!scheduledAt) return false;
    const scheduledDay = startOfDay(new Date(scheduledAt));
    if (filter === "today") return scheduledDay.getTime() === today.getTime();
    if (filter === "upcoming")
      return scheduledDay.getTime() >= tomorrow.getTime();
    return false;
  });
}

export function subtaskCounts(items: TodoItemResource[]) {
  const counts = new Map<string, { completed: number; total: number }>();
  for (const item of items) {
    if (!item.parentTodoId) continue;
    const count = counts.get(item.parentTodoId) ?? { completed: 0, total: 0 };
    count.total += 1;
    if (item.completed) count.completed += 1;
    counts.set(item.parentTodoId, count);
  }
  return counts;
}

export function filterCompletedTodos(
  items: TodoItemResource[],
  filter: CompletedTaskFilter,
) {
  if (filter === "all") return items;
  const today = startOfDay(new Date());
  const start = filter === "today" ? today : addDays(today, -6);
  return items.filter((item) => completedTimestamp(item) >= start.getTime());
}

export function groupCompletedTodos(items: TodoItemResource[]) {
  const today = startOfDay(new Date());
  const yesterday = addDays(today, -1);
  const buckets = new Map<
    string,
    { sortAt: number; items: TodoItemResource[] }
  >();
  for (const item of items) {
    const completedAt = new Date(item.completedAt ?? item.updatedAt);
    const day = startOfDay(completedAt);
    const label =
      day.getTime() === today.getTime()
        ? "今天已完成"
        : day.getTime() === yesterday.getTime()
          ? "昨天已完成"
          : new Intl.DateTimeFormat("zh-CN", {
              month: "long",
              day: "numeric",
            }).format(completedAt);
    const bucket = buckets.get(label) ?? { sortAt: day.getTime(), items: [] };
    bucket.items.push(item);
    buckets.set(label, bucket);
  }
  return [...buckets.entries()]
    .sort(([, left], [, right]) => right.sortAt - left.sortAt)
    .map(([label, bucket]) => ({
      label,
      items: bucket.items.sort(
        (left, right) => completedTimestamp(right) - completedTimestamp(left),
      ),
    }));
}

function completedTimestamp(item: TodoItemResource) {
  return new Date(item.completedAt ?? item.updatedAt).getTime();
}

export function formatTaskTime(item: TodoItemResource) {
  const planned = item.startAt
    ? `${formatDateTime(item.startAt, item.allDay)}${item.allDay ? " · 全天" : ""}`
    : "未安排";
  return item.dueAt
    ? `${planned} · 截止 ${formatDateTime(item.dueAt)}`
    : planned;
}

export function formatCompletedTime(item: TodoItemResource) {
  const completedAt = new Date(item.completedAt ?? item.updatedAt);
  const day = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
  }).format(completedAt);
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(completedAt);
  return `完成于 ${day} · ${time}`;
}

export function formatCalendarTitle(info: DatesSetArg) {
  if (info.view.type === "dayGridMonth") {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "long",
    }).format(info.view.currentStart);
  }
  const end = new Date(info.end.getTime() - 1);
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
  });
  return `${info.start.getFullYear()}年${formatter.format(info.start)} — ${formatter.format(end)}`;
}

export function priorityLabel(priority: TodoPriority) {
  return priority === "high" ? "高" : priority === "medium" ? "中" : "低";
}

function compareTodos(left: TodoItemResource, right: TodoItemResource) {
  const priority = { high: 0, medium: 1, low: 2 } satisfies Record<
    TodoPriority,
    number
  >;
  return (
    (left.startAt ?? "9999").localeCompare(right.startAt ?? "9999") ||
    priority[left.priority] - priority[right.priority] ||
    left.title.localeCompare(right.title, "zh-CN")
  );
}

export function pickUndoFields(item: TodoItemResource): TodoUndo["restore"] {
  return {
    allDay: item.allDay,
    completed: item.completed,
    completedAt: item.completedAt,
    endAt: item.endAt,
    startAt: item.startAt,
  };
}

export function formatDateTime(timestamp: string, dateOnly = false) {
  const options: Intl.DateTimeFormatOptions = dateOnly
    ? { month: "numeric", day: "numeric" }
    : {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      };
  return new Intl.DateTimeFormat("zh-CN", options).format(new Date(timestamp));
}

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function toLocalInputValue(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function toLocalDateValue(date: Date) {
  return toLocalInputValue(date).slice(0, 10);
}

export function inputToTimestamp(value: string) {
  return value ? new Date(value).toISOString() : null;
}

export function normalizeTags(value: string) {
  const seen = new Set<string>();
  return value
    .split(/[，,]/)
    .flatMap((raw) => {
      const tag = raw.trim();
      const key = tag.toLocaleLowerCase();
      if (!tag || seen.has(key)) return [];
      seen.add(key);
      return [tag];
    })
    .slice(0, 20);
}

// One assistant request can both add todos and change existing ones; the status names what happened.
export function describeAssistantResult(before: TodoItemResource[], after: TodoItemResource[], noun: string) {
  const previous = new Map(before.map((item) => [item.id, item.updatedAt]));
  const added = after.filter((item) => !previous.has(item.id)).length;
  const updated = after.filter((item) => previous.has(item.id) && previous.get(item.id) !== item.updatedAt).length;
  if (!updated) return `已添加 ${added} 项${noun}`;
  return added ? `已添加 ${added} 项、更新 ${updated} 项${noun}` : `已更新 ${updated} 项${noun}`;
}
