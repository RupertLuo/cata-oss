import { TodoNotes } from "./TodoNotes";
import { Flag, Trash2 } from "lucide-react";
import { useMemo } from "react";
import type { TodoItemResource } from "../../local-backend/contracts";
import {
  groupTodos,
  groupCompletedTodos,
  subtaskCounts,
  priorityLabel,
  formatTaskTime,
  formatCompletedTime,
  type ActiveTaskFilter,
  type CompletedTaskFilter,
} from "./todo-presentation";

export function TaskView({
  activeFilter,
  allItems,
  completed,
  completedFilter,
  items,
  onCompletedFilterChange,
  onDelete,
  onEdit,
  onFilterChange,
  onProjectFilterChange,
  onTagFilterChange,
  onToggle,
  projectFilter,
  projectOptions,
  tagFilter,
  tagOptions,
}: {
  activeFilter: ActiveTaskFilter;
  allItems: TodoItemResource[];
  completed: boolean;
  completedFilter: CompletedTaskFilter;
  items: TodoItemResource[];
  onCompletedFilterChange(filter: CompletedTaskFilter): void;
  onDelete(item: TodoItemResource, trigger: HTMLButtonElement): void;
  onEdit(item: TodoItemResource, trigger: HTMLButtonElement): void;
  onFilterChange(filter: ActiveTaskFilter): void;
  onProjectFilterChange(project: string): void;
  onTagFilterChange(tag: string): void;
  onToggle(item: TodoItemResource): void;
  projectFilter: string;
  projectOptions: string[];
  tagFilter: string;
  tagOptions: string[];
}) {
  const groups = useMemo(
    () => (completed ? groupCompletedTodos(items) : groupTodos(items)),
    [completed, items],
  );
  const itemById = useMemo(
    () => new Map(allItems.map((item) => [item.id, item])),
    [allItems],
  );
  const childCounts = useMemo(() => subtaskCounts(allItems), [allItems]);
  return (
    <div className="todo-task-view">
      <div className="todo-task-heading">
        <div>
          <h2>{completed ? "已完成" : "任务"}</h2>
          <p>
            {completed
              ? "已完成任务会保留在这里，可随时恢复。"
              : "按计划日期整理"}
          </p>
        </div>
        <div className="todo-filter-stack">
          {!completed ? (
            <div aria-label="待办筛选" className="todo-task-filters">
              <TaskFilterButton
                active={activeFilter === "all"}
                label="全部"
                onClick={() => onFilterChange("all")}
              />
              <TaskFilterButton
                active={activeFilter === "today"}
                label="今天"
                onClick={() => onFilterChange("today")}
              />
              <TaskFilterButton
                active={activeFilter === "upcoming"}
                label="即将到来"
                onClick={() => onFilterChange("upcoming")}
              />
              <TaskFilterButton
                active={activeFilter === "overdue"}
                label="逾期"
                onClick={() => onFilterChange("overdue")}
              />
              <TaskFilterButton
                active={activeFilter === "unscheduled"}
                label="未安排"
                onClick={() => onFilterChange("unscheduled")}
              />
            </div>
          ) : (
            <div aria-label="已完成筛选" className="todo-task-filters">
              <TaskFilterButton
                active={completedFilter === "all"}
                label="已完成全部"
                onClick={() => onCompletedFilterChange("all")}
              />
              <TaskFilterButton
                active={completedFilter === "today"}
                label="已完成今天"
                onClick={() => onCompletedFilterChange("today")}
              />
              <TaskFilterButton
                active={completedFilter === "week"}
                label="已完成近 7 天"
                onClick={() => onCompletedFilterChange("week")}
              />
            </div>
          )}
          {projectOptions.length || tagOptions.length ? (
            <div
              aria-label="项目和标签筛选"
              className="todo-organization-filters"
            >
              {projectOptions.length ? (
                <select
                  aria-label="筛选项目"
                  onChange={(event) =>
                    onProjectFilterChange(event.target.value)
                  }
                  value={projectFilter}
                >
                  <option value="">所有项目</option>
                  {projectOptions.map((project) => (
                    <option key={project} value={project}>
                      {project}
                    </option>
                  ))}
                </select>
              ) : null}
              {tagOptions.length ? (
                <select
                  aria-label="筛选标签"
                  onChange={(event) => onTagFilterChange(event.target.value)}
                  value={tagFilter}
                >
                  <option value="">所有标签</option>
                  {tagOptions.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className="todo-task-columns">
        <span>任务</span>
        <span>优先级</span>
        <span>{completed ? "完成时间" : "计划与截止"}</span>
      </div>
      <div className="todo-task-list">
        {groups.length ? (
          groups.map((group) => (
            <section className="todo-task-group" key={group.label}>
              <h2>
                {group.label}
                <span>{group.items.length}</span>
              </h2>
              {group.items.map((item) => (
                <div
                  className={`todo-task-row${item.completed ? " is-completed" : ""}`}
                  key={item.id}
                >
                  <button
                    aria-label={
                      item.completed
                        ? `恢复 ${item.title}`
                        : `完成 ${item.title}`
                    }
                    className="todo-check"
                    onClick={() => onToggle(item)}
                    type="button"
                  >
                    {item.completed ? "✓" : ""}
                  </button>
                  <div>
                    <button
                      aria-label={`编辑 ${item.title}`}
                      className="todo-task-title"
                      onClick={(event) => onEdit(item, event.currentTarget)}
                      type="button"
                    >
                      {item.title}
                    </button>
                    <TaskMetadata
                      childCount={childCounts.get(item.id)}
                      item={item}
                      parent={
                        item.parentTodoId
                          ? itemById.get(item.parentTodoId)
                          : undefined
                      }
                    />
                    {item.notes ? <TodoNotes notes={item.notes} /> : null}
                  </div>
                  <span className={`todo-priority is-${item.priority}`}>
                    <Flag size={13} />
                    {priorityLabel(item.priority)}
                  </span>
                  <time>
                    {completed
                      ? formatCompletedTime(item)
                      : formatTaskTime(item)}
                  </time>
                  <button
                    aria-label={`删除 ${item.title}`}
                    className="todo-task-delete"
                    onClick={(event) => onDelete(item, event.currentTarget)}
                    type="button"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </section>
          ))
        ) : (
          <div className="todo-empty">
            {completed
              ? "还没有已完成任务。"
              : "暂无待办。点击“新建任务”或交给 AI 助手安排。"}
          </div>
        )}
      </div>
    </div>
  );
}

function TaskFilterButton({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick(): void;
}) {
  return (
    <button
      aria-label={`筛选${label}`}
      aria-pressed={active}
      className={active ? "is-active" : ""}
      onClick={onClick}
      type="button"
    >
      {label}
    </button>
  );
}

function TaskMetadata({
  childCount,
  item,
  parent,
}: {
  childCount: { completed: number; total: number } | undefined;
  item: TodoItemResource;
  parent: TodoItemResource | undefined;
}) {
  if (!item.project && !item.tags.length && !parent && !childCount) return null;
  return (
    <div className="todo-task-metadata">
      {parent ? (
        <span className="todo-parent-task">↳ {parent.title}</span>
      ) : null}
      {childCount ? (
        <span>
          {childCount.completed}/{childCount.total} 子任务
        </span>
      ) : null}
      {item.project ? (
        <span className="todo-project-chip">{item.project}</span>
      ) : null}
      {item.tags.map((tag) => (
        <span className="todo-tag-chip" key={tag}>
          #{tag}
        </span>
      ))}
    </div>
  );
}
