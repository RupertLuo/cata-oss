import FullCalendar from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/daygrid";
import interactionPlugin, { Draggable } from "@fullcalendar/interaction";
import timeGridPlugin from "@fullcalendar/timegrid";
import zhCnLocale from "@fullcalendar/core/locales/zh-cn";
import type {
  DateSelectArg,
  DatesSetArg,
  EventChangeArg,
  EventClickArg,
  EventInput,
} from "@fullcalendar/core";
import type { DateClickArg, EventDragStopArg, EventReceiveArg } from "@fullcalendar/interaction";
import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Paperclip,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { TodoItemResource } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { recordFailure } from "../../platform/error-diagnostics";
import { hasFileTransfer, transferredFiles } from "../../platform/file-transfer";
import { TaskView } from "./TaskView";
import { TaskEditor, type TaskDraft } from "./TaskEditor";
import { useTodoResource, type TodoCommands } from "./useTodoResource";
import { describeAssistantResult, filterActiveTodos, filterCompletedTodos, formatCalendarTitle, formatDateTime, inputToTimestamp, pickUndoFields, priorityLabel, toLocalDateValue, toLocalInputValue, type ActiveTaskFilter, type CompletedTaskFilter, type TodoPanelMode, type TodoUndo } from "./todo-presentation";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ProductTitlebar } from "../../ui/patterns/product-titlebar/ProductTitlebar";
import "./todo-page.css";

export type { TodoCommands } from "./useTodoResource";

const ASSISTANT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export function TodoPage({
  commands,
  onOpenCountChange,
  titlebarLeading,
}: {
  commands: TodoCommands;
  onOpenCountChange(count: number): void;
  titlebarLeading?: ReactNode;
}) {
  const { resource, resourceRef, failure, setFailure, acceptResource, refresh, enqueueMutation, persist } = useTodoResource(commands, onOpenCountChange);
  const calendarRef = useRef<FullCalendar | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const panelTriggerRef = useRef<HTMLElement | null>(null);
  const unscheduledListRef = useRef<HTMLDivElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const deleteCancelRef = useRef<HTMLButtonElement | null>(null);
  const [mode, setMode] = useState<"tasks" | "completed" | "calendar">("tasks");
  const [calendarView, setCalendarView] = useState<"timeGridWeek" | "dayGridMonth">("timeGridWeek");
  const [calendarTitle, setCalendarTitle] = useState("");
  const [query, setQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState<ActiveTaskFilter>("all");
  const [completedFilter, setCompletedFilter] = useState<CompletedTaskFilter>("all");
  const [projectFilter, setProjectFilter] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [panelMode, setPanelMode] = useState<TodoPanelMode>("closed");
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [placementItemId, setPlacementItemId] = useState<string | null>(null);
  const [draggingCalendarItemId, setDraggingCalendarItemId] = useState<string | null>(null);
  const [compactPanel, setCompactPanel] = useState(() => (
    typeof window.matchMedia === "function" && window.matchMedia("(max-width: 980px)").matches
  ));
  const [assistantText, setAssistantText] = useState("");
  const [attachment, setAttachment] = useState<{ dataUrl: string; name: string } | null>(null);
  const [assistantStatus, setAssistantStatus] = useState<string | null>(null);
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [newTaskStart, setNewTaskStart] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<TodoItemResource | null>(null);
  const [toast, setToast] = useState<{ message: string; undo?: TodoUndo } | null>(null);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 980px)");
    const change = () => setCompactPanel(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);

  const closePanel = useCallback((restoreFocus = true) => {
    const trigger = panelTriggerRef.current;
    setPanelMode("closed");
    setPlacementItemId(null);
    if (restoreFocus) window.setTimeout(() => trigger?.focus(), 0);
  }, []);

  const showPanel = useCallback((next: Exclude<TodoPanelMode, "closed">, trigger?: HTMLElement, itemId?: string) => {
    panelTriggerRef.current = trigger ?? null;
    if (itemId) setSelectedItemId(itemId);
    setPanelMode(next);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.undo ? 4_000 : 1_800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const matchingItems = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return (resource?.items ?? []).filter((item) => (
      !normalized
      || item.title.toLocaleLowerCase().includes(normalized)
      || item.notes?.toLocaleLowerCase().includes(normalized)));
  }, [query, resource]);

  const projectOptions = useMemo(
    () => [...new Set((resource?.items ?? []).flatMap((item) => item.project ? [item.project] : []))].sort(),
    [resource],
  );
  const tagOptions = useMemo(
    () => [...new Set((resource?.items ?? []).flatMap((item) => item.tags))].sort(),
    [resource],
  );
  const organizedItems = useMemo(
    () => matchingItems.filter((item) => (
      (!projectFilter || item.project === projectFilter)
      && (!tagFilter || item.tags.includes(tagFilter))
    )),
    [matchingItems, projectFilter, tagFilter],
  );
  const activeItems = useMemo(() => organizedItems.filter((item) => !item.completed), [organizedItems]);
  const visibleActiveItems = useMemo(
    () => filterActiveTodos(activeItems, activeFilter),
    [activeFilter, activeItems],
  );
  const completedItems = useMemo(() => organizedItems.filter((item) => item.completed), [organizedItems]);
  const visibleCompletedItems = useMemo(
    () => filterCompletedTodos(completedItems, completedFilter),
    [completedFilter, completedItems],
  );
  const openCount = useMemo(
    () => (resource?.items ?? []).filter((item) => !item.completed).length,
    [resource],
  );
  const selectedItem = useMemo(
    () => (resource?.items ?? []).find((item) => item.id === selectedItemId) ?? null,
    [resource, selectedItemId],
  );
  const deleteChildCount = useMemo(
    () => deleteTarget ? (resource?.items ?? []).filter((item) => item.parentTodoId === deleteTarget.id).length : 0,
    [deleteTarget, resource],
  );
  const unscheduledItems = useMemo(
    () => activeItems.filter((item) => !item.startAt),
    [activeItems],
  );

  const events = useMemo<EventInput[]>(() => activeItems.flatMap((item) => {
    const start = item.startAt;
    if (!start) return [];
    return [{
      id: item.id,
      title: item.title,
      start: item.allDay ? toLocalDateValue(new Date(start)) : start,
      end: item.endAt
        ? item.allDay ? toLocalDateValue(new Date(item.endAt)) : item.endAt
        : undefined,
      allDay: item.allDay,
      classNames: [`todo-calendar-event--${item.priority}`],
    }];
  }), [activeItems]);

  useEffect(() => {
    if (panelMode !== "unscheduled" || !unscheduledListRef.current) return;
    const draggable = new Draggable(unscheduledListRef.current, {
      itemSelector: ".todo-unscheduled-item",
      eventData: (element) => {
        const item = resourceRef.current?.items.find((candidate) => candidate.id === element.dataset.todoId);
        return item ? { create: true, id: item.id, title: item.title } : { create: false };
      },
    });
    return () => draggable.destroy();
  }, [panelMode, unscheduledItems.length]);

  const updateItem = useCallback(
    (id: string, change: (item: TodoItemResource) => TodoItemResource) => persist(
      (items) => items.map((item) => item.id === id ? change(item) : item),
    ),
    [persist],
  );

  const toggleItem = useCallback((item: TodoItemResource) => {
    const items = resourceRef.current?.items ?? [];
    if (!item.completed && items.some((candidate) => candidate.parentTodoId === item.id && !candidate.completed)) {
      setFailure("请先完成所有子任务，再完成父任务。");
      return;
    }
    const parent = item.parentTodoId
      ? items.find((candidate) => candidate.id === item.parentTodoId)
      : null;
    if (item.completed && parent?.completed) {
      setFailure("请先恢复父任务，再恢复子任务。");
      return;
    }
    const undo: TodoUndo = {
      id: item.id,
      restore: pickUndoFields(item),
    };
    void updateItem(item.id, (current) => {
      const now = new Date().toISOString();
      return {
        ...current,
        completed: !current.completed,
        completedAt: current.completed ? null : now,
        updatedAt: now,
      };
    }).then((result) => {
      if (result) setToast({
        message: item.completed ? `已恢复「${item.title}」` : `已完成「${item.title}」`,
        undo,
      });
    });
  }, [updateItem]);

  const requestDelete = useCallback((item: TodoItemResource, trigger: HTMLElement) => {
    deleteTriggerRef.current = trigger;
    setDeleteTarget(item);
  }, []);

  // Subtasks must point at an existing parent, so they leave with it.
  const deleteItem = useCallback((item: TodoItemResource) => {
    if (!resourceRef.current?.items.some((candidate) => candidate.id === item.id)) return;
    let childCount = 0;
    void persist((items) => {
      childCount = items.filter((candidate) => candidate.parentTodoId === item.id).length;
      return items.filter((candidate) => candidate.id !== item.id && candidate.parentTodoId !== item.id);
    }).then((result) => {
      if (!result) return;
      setPlacementItemId((current) => current && result.items.some((candidate) => candidate.id === current) ? current : null);
      setToast({ message: childCount > 0 ? `已删除「${item.title}」及 ${childCount} 个子任务` : `已删除「${item.title}」` });
    });
  }, [persist]);

  useEffect(() => {
    if (panelMode === "detail" && resource && !selectedItem) closePanel(false);
  }, [closePanel, panelMode, resource, selectedItem]);

  const undoLastChange = useCallback((undo: TodoUndo) => {
    void updateItem(undo.id, (item) => ({
      ...item,
      ...undo.restore,
      updatedAt: new Date().toISOString(),
    })).then((result) => {
      if (result) setToast({ message: "已撤销" });
    });
  }, [updateItem]);

  const scheduleItem = useCallback((
    id: string,
    start: Date,
    allDay: boolean,
    end?: Date | null,
  ) => {
    const item = resourceRef.current?.items.find((candidate) => candidate.id === id);
    if (!item) return Promise.resolve(null);
    const undo: TodoUndo = { id, restore: pickUndoFields(item) };
    const scheduledEnd = allDay ? null : end ?? new Date(start.getTime() + 30 * 60_000);
    return updateItem(id, (current) => ({
      ...current,
      startAt: start.toISOString(),
      endAt: scheduledEnd?.toISOString() ?? null,
      allDay,
      updatedAt: new Date().toISOString(),
    })).then((result) => {
      if (result) {
        setPlacementItemId(null);
        setToast({ message: `已安排「${item.title}」`, undo });
      }
      return result;
    });
  }, [updateItem]);

  const unscheduleItem = useCallback((id: string) => {
    const item = resourceRef.current?.items.find((candidate) => candidate.id === id);
    if (!item?.startAt || item.completed) return;
    const undo: TodoUndo = { id, restore: pickUndoFields(item) };
    void updateItem(id, (current) => ({
      ...current,
      startAt: null,
      endAt: null,
      allDay: false,
      updatedAt: new Date().toISOString(),
    })).then((result) => {
      if (result) setToast({ message: `已将「${item.title}」移回未安排`, undo });
    });
  }, [updateItem]);

  const handleEventChange = useCallback((info: EventChangeArg) => {
    const event = info.event;
    const item = resourceRef.current?.items.find((candidate) => candidate.id === event.id);
    if (!item) {
      info.revert();
      return;
    }
    const undo: TodoUndo = { id: item.id, restore: pickUndoFields(item) };
    void updateItem(event.id, (item) => ({
      ...item,
      startAt: event.start?.toISOString() ?? null,
      endAt: event.allDay ? null : event.end?.toISOString() ?? null,
      allDay: event.allDay,
      updatedAt: new Date().toISOString(),
    })).then((result) => {
      if (!result) info.revert();
      else setToast({ message: `已调整「${item.title}」`, undo });
    });
  }, [updateItem]);

  const handleEventClick = useCallback((info: EventClickArg) => {
    showPanel("detail", info.el, info.event.id);
  }, [showPanel]);

  const handleEventReceive = useCallback((info: EventReceiveArg) => {
    if (!info.event.start) {
      info.revert();
      return;
    }
    void scheduleItem(info.event.id, info.event.start, info.event.allDay, info.event.end)
      .then((result) => { if (!result) info.revert(); });
  }, [scheduleItem]);

  const handleEventDragStop = useCallback((info: EventDragStopArg) => {
    setDraggingCalendarItemId(null);
    const target = document.elementFromPoint(info.jsEvent.clientX, info.jsEvent.clientY);
    if (target?.closest("[data-unscheduled-drop]")) unscheduleItem(info.event.id);
  }, [unscheduleItem]);

  const changeCalendarView = (next: "timeGridWeek" | "dayGridMonth") => {
    setCalendarView(next);
    calendarRef.current?.getApi().changeView(next);
  };

  const changeMode = (next: "tasks" | "completed" | "calendar") => {
    setMode(next);
    if (next !== "calendar" && panelMode === "unscheduled") closePanel(false);
  };

  const handleDatesSet = useCallback((info: DatesSetArg) => {
    setCalendarTitle(formatCalendarTitle(info));
  }, []);

  const handleSelect = (selection: DateSelectArg) => {
    if (placementItemId) {
      void scheduleItem(placementItemId, selection.start, selection.allDay, selection.end);
      calendarRef.current?.getApi().unselect();
      return;
    }
    setNewTaskStart(toLocalInputValue(selection.start));
    showPanel("new");
    calendarRef.current?.getApi().unselect();
  };

  const handleDateClick = (selection: DateClickArg) => {
    if (placementItemId) void scheduleItem(placementItemId, selection.date, selection.allDay);
  };

  const acceptImage = (file: File | undefined) => {
    if (!file || assistantBusy) return;
    if (!ASSISTANT_IMAGE_TYPES.includes(file.type)) {
      setAssistantStatus("仅支持 PNG、JPG、WebP 图片。");
      return;
    }
    if (file.size > 7_500_000) {
      setAssistantStatus("图片过大，请选择 7.5 MB 以内的截图。");
      return;
    }
    setAssistantStatus(null);
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" && setAttachment({ dataUrl: reader.result, name: file.name });
    reader.onerror = () => setAssistantStatus("无法读取图片，请重试。");
    reader.readAsDataURL(file);
  };
  const acceptTransfer = (event: React.SyntheticEvent, transfer: DataTransfer) => {
    const files = transferredFiles(transfer);
    if (!files.length) return;
    event.preventDefault();
    acceptImage(files[0]);
  };

  const submitAssistant = async () => {
    if (assistantBusy || (!assistantText.trim() && !attachment)) return;
    setAssistantBusy(true);
    setAssistantStatus("正在识别日程…");
    try {
      const input = {
        text: assistantText.trim(),
        imageDataUrl: attachment?.dataUrl ?? null,
        now: new Date().toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      };
      const result = await enqueueMutation(async () => {
        const current = resourceRef.current;
        if (!current) throw new Error("todos are not loaded");
        const next = await commands.aiCreateTodos({
          expectedRevision: current.revision,
          ...input,
        });
        acceptResource(next);
        return describeAssistantResult(current.items, next.items, "日程");
      });
      setAssistantText("");
      setAttachment(null);
      setAssistantStatus(result);
      setMode("tasks");
    } catch (error) {
      recordFailure("todos.ai-create", error);
      setAssistantStatus(error instanceof LocalApiError && error.code === "todo_request_invalid"
        ? "没有识别到明确日程，请补充时间或事项。"
        : "AI 助手暂时不可用，请检查 DeepSeek 连接后重试。");
    } finally {
      setAssistantBusy(false);
    }
  };

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closePanel();
      return;
    }
    if (!compactPanel || event.key !== "Tab") return;
    const focusable = [...(panelRef.current?.querySelectorAll<HTMLElement>(
      "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])",
    ) ?? [])];
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    if ((!event.shiftKey && document.activeElement === last) || (event.shiftKey && document.activeElement === first)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };

  const panelTitle = panelMode === "new"
    ? "新建任务"
    : panelMode === "detail"
      ? "任务详情"
      : panelMode === "unscheduled"
        ? "未安排任务"
        : "AI 助手";

  return (
    <CatalystTabs.Root className="todo-page" value={mode} onValueChange={changeMode} render={<section />}>
      <ProductTitlebar aria-label="待办导航" className="todo-titlebar" title="待办" titlebarLeading={titlebarLeading}>
        <CatalystTabs.List activateOnFocus className="todo-tabs" aria-label="待办视图">
          <CatalystTabs.Indicator className="todo-tab-pill" />
          <CatalystTabs.Tab value="tasks">任务{resource ? <> <span>{openCount}</span></> : null}</CatalystTabs.Tab>
          <CatalystTabs.Tab value="completed">已完成</CatalystTabs.Tab>
          <CatalystTabs.Tab value="calendar">日历</CatalystTabs.Tab>
        </CatalystTabs.List>
        <div className="todo-titlebar-actions">
          <label className="todo-search">
            <Search aria-hidden="true" size={14} />
            <input aria-label="搜索待办" onChange={(event) => setQuery(event.target.value)} placeholder="搜索待办" value={query} />
          </label>
          <button aria-expanded={panelMode === "new"} className="todo-toolbar-button" onClick={(event) => showPanel("new", event.currentTarget)} type="button"><Plus size={14} />新建任务</button>
          <button aria-expanded={panelMode === "assistant"} className={`todo-toolbar-button${panelMode === "assistant" ? " is-active" : ""}`} onClick={(event) => panelMode === "assistant" ? closePanel() : showPanel("assistant", event.currentTarget)} type="button"><Sparkles size={14} />AI 助手</button>
        </div>
      </ProductTitlebar>

      <div className={`todo-workspace${panelMode !== "closed" ? " has-panel" : ""}`}>
        <main aria-hidden={compactPanel && panelMode !== "closed" ? true : undefined} className="todo-main" inert={compactPanel && panelMode !== "closed" ? true : undefined}>
          {failure ? <div className="todo-failure" role="alert">{failure}<button onClick={() => void refresh()} type="button">重试</button></div> : null}
          {mode === "tasks" || mode === "completed" ? (
            <TaskView activeFilter={activeFilter} allItems={resource?.items ?? []} completed={mode === "completed"} completedFilter={completedFilter} items={mode === "completed" ? visibleCompletedItems : visibleActiveItems} onCompletedFilterChange={setCompletedFilter} onDelete={requestDelete} onEdit={(item, trigger) => showPanel("detail", trigger, item.id)} onFilterChange={setActiveFilter} onProjectFilterChange={setProjectFilter} onTagFilterChange={setTagFilter} onToggle={toggleItem} projectFilter={projectFilter} projectOptions={projectOptions} tagFilter={tagFilter} tagOptions={tagOptions} />
          ) : (
            <div className="todo-calendar-view">
              <div className="todo-calendar-toolbar">
                <div>
                  <h2>{calendarTitle || "日历"}</h2>
                  <p>按计划时间查看同一批任务</p>
                </div>
                <div className="todo-calendar-controls">
                  <div className="todo-segmented is-compact">
                    <button className={calendarView === "timeGridWeek" ? "is-active" : ""} onClick={() => changeCalendarView("timeGridWeek")} type="button">周</button>
                    <button className={calendarView === "dayGridMonth" ? "is-active" : ""} onClick={() => changeCalendarView("dayGridMonth")} type="button">月</button>
                  </div>
                  <button
                    aria-expanded={panelMode === "unscheduled"}
                    className={`todo-unscheduled${draggingCalendarItemId ? " is-drop-target" : ""}`}
                    data-unscheduled-drop
                    onClick={(event) => panelMode === "unscheduled" ? closePanel() : showPanel("unscheduled", event.currentTarget)}
                    type="button"
                  >
                    {draggingCalendarItemId ? "松开移回未安排" : "未安排"}
                    {unscheduledItems.length ? <span aria-hidden="true" /> : null}
                  </button>
                  <button aria-label="上一周期" className="todo-icon-button" onClick={() => calendarRef.current?.getApi().prev()} type="button"><ChevronLeft size={17} /></button>
                  <button className="todo-today-button" onClick={() => calendarRef.current?.getApi().today()} type="button">{calendarView === "timeGridWeek" ? "本周" : "本月"}</button>
                  <button aria-label="下一周期" className="todo-icon-button" onClick={() => calendarRef.current?.getApi().next()} type="button"><ChevronRight size={17} /></button>
                </div>
              </div>
              <div className="todo-fullcalendar">
                <FullCalendar
                  allDayText="全天"
                  dateClick={handleDateClick}
                  dayMaxEvents
                  defaultTimedEventDuration="00:30:00"
                  droppable
                  editable
                  eventChange={handleEventChange}
                  eventClick={handleEventClick}
                  eventDragStart={(info) => setDraggingCalendarItemId(info.event.id)}
                  eventDragStop={handleEventDragStop}
                  eventDurationEditable={false}
                  eventReceive={handleEventReceive}
                  eventTimeFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
                  events={events}
                  firstDay={1}
                  headerToolbar={false}
                  initialView={calendarView}
                  locale={zhCnLocale}
                  nowIndicator
                  plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin]}
                  ref={calendarRef}
                  select={handleSelect}
                  selectable
                  slotDuration="00:30:00"
                  snapDuration="00:15:00"
                  slotMaxTime="20:00:00"
                  slotMinTime="08:00:00"
                  slotLabelFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
                  datesSet={handleDatesSet}
                  height="100%"
                />
              </div>
            </div>
          )}
        </main>

        {panelMode !== "closed" ? (
          <>
            <button aria-label="关闭辅助面板" className="todo-panel-backdrop" onClick={() => closePanel()} type="button" />
            <aside
              aria-label={`辅助面板：${panelTitle}`}
              aria-modal={compactPanel ? true : undefined}
              className="todo-side-panel"
              onKeyDown={handlePanelKeyDown}
              ref={panelRef}
              role={compactPanel ? "dialog" : undefined}
            >
              <header className="todo-panel-header">
                <div><strong>{panelTitle}</strong><span>{panelMode === "assistant" ? "DeepSeek Flash" : panelMode === "unscheduled" ? `${unscheduledItems.length} 项` : ""}</span></div>
                <button aria-label="关闭辅助面板" onClick={() => closePanel()} type="button"><X size={18} /></button>
              </header>

              {panelMode === "assistant" ? (
                <div className="todo-assistant-panel">
                  <div className="todo-assistant-body">
                    <div className="todo-assistant-intro"><span><Sparkles size={15} /></span><p><strong>告诉我需要创建、整理或安排什么，也可以添加日程截图。</strong><small>识别后会直接生成结构化日程，不创建 Agent 会话。</small></p></div>
                    {assistantStatus ? <div className="todo-assistant-status" role="status">{assistantStatus}</div> : null}
                  </div>
                  <div
                    className="todo-assistant-composer"
                    onDragOver={(event) => {
                      if (hasFileTransfer(event.dataTransfer)) event.preventDefault();
                    }}
                    onDrop={(event) => {
                      // Never let a file drop fall through to the window's default navigation.
                      if (hasFileTransfer(event.dataTransfer)) event.preventDefault();
                      acceptTransfer(event, event.dataTransfer);
                    }}
                    onPaste={(event) => acceptTransfer(event, event.clipboardData)}
                  >
                    {attachment ? <div className="todo-attachment-chip"><img alt="" src={attachment.dataUrl} />{attachment.name}<button aria-label="移除附件" onClick={() => setAttachment(null)} type="button"><X size={13} /></button></div> : null}
                    <textarea
                      aria-label="告诉 AI 助手日程需求"
                      onChange={(event) => setAssistantText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        void submitAssistant();
                      }}
                      placeholder="创建、整理或安排任务，也可以添加日程截图"
                      value={assistantText}
                    />
                    <div>
                      <button aria-label="添加日程截图" className="todo-attach-button" onClick={() => attachmentInputRef.current?.click()} type="button"><Paperclip size={18} /></button>
                      <span>支持 PNG、JPG、WebP</span>
                      <button aria-label="提交日程需求" className="todo-assistant-send" disabled={assistantBusy || (!assistantText.trim() && !attachment)} onClick={() => void submitAssistant()} type="button"><ArrowUp size={17} /></button>
                    </div>
                    <input
                      accept={ASSISTANT_IMAGE_TYPES.join(",")}
                      hidden
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.currentTarget.value = "";
                        acceptImage(file);
                      }}
                      ref={attachmentInputRef}
                      type="file"
                    />
                  </div>
                </div>
              ) : null}

              {panelMode === "unscheduled" ? (
                <div className="todo-unscheduled-panel">
                  <p>拖动整条任务到日历，或先选择任务再点击日历位置。</p>
                  <div className="todo-unscheduled-list" ref={unscheduledListRef}>
                    {unscheduledItems.length ? unscheduledItems.map((item) => (
                      <button
                        aria-pressed={placementItemId === item.id}
                        className={`todo-unscheduled-item${placementItemId === item.id ? " is-selected" : ""}`}
                        data-todo-id={item.id}
                        key={item.id}
                        onClick={() => {
                          const next = placementItemId === item.id ? null : item.id;
                          setPlacementItemId(next);
                          if (compactPanel && next) setPanelMode("closed");
                        }}
                        type="button"
                      >
                        <strong>{item.title}</strong>
                        <small>{priorityLabel(item.priority)}优先级{item.dueAt ? ` · 截止 ${formatDateTime(item.dueAt)}` : ""}</small>
                      </button>
                    )) : <div className="todo-panel-empty">所有未完成任务都已安排。</div>}
                  </div>
                </div>
              ) : null}

              {panelMode === "new" ? (
                <TaskEditor
                  initialStart={newTaskStart}
                  items={resource?.items ?? []}
                  onCancel={() => { closePanel(); setNewTaskStart(""); }}
                  onSave={(draft) => {
                    const now = new Date().toISOString();
                    return persist((items) => [...items, {
                      id: `todo-${crypto.randomUUID()}`,
                      title: draft.title,
                      notes: draft.notes || null,
                      completed: false,
                      completedAt: null,
                      project: draft.project || null,
                      tags: draft.tags,
                      parentTodoId: draft.parentTodoId || null,
                      priority: draft.priority,
                      startAt: inputToTimestamp(draft.start),
                      endAt: inputToTimestamp(draft.end),
                      dueAt: inputToTimestamp(draft.due),
                      allDay: draft.allDay,
                      createdAt: now,
                      updatedAt: now,
                    }]).then((result) => {
                      if (result) {
                        closePanel();
                        setNewTaskStart("");
                        setMode("tasks");
                        setToast({ message: "任务已创建" });
                      }
                      return Boolean(result);
                    });
                  }}
                />
              ) : null}

              {panelMode === "detail" && selectedItem ? (
                <TaskEditor
                  item={selectedItem}
                  items={resource?.items ?? []}
                  key={selectedItem.id}
                  onCancel={() => closePanel()}
                  onDelete={(trigger) => requestDelete(selectedItem, trigger)}
                  onToggle={() => toggleItem(selectedItem)}
                  onSave={(draft) => updateItem(selectedItem.id, (current) => ({
                    ...current,
                    title: draft.title,
                    notes: draft.notes || null,
                    priority: draft.priority,
                    project: draft.project || null,
                    tags: draft.tags,
                    parentTodoId: draft.parentTodoId || null,
                    startAt: inputToTimestamp(draft.start),
                    endAt: inputToTimestamp(draft.end),
                    dueAt: inputToTimestamp(draft.due),
                    allDay: draft.allDay,
                    updatedAt: new Date().toISOString(),
                  })).then((result) => {
                    if (result) {
                      closePanel();
                      setToast({ message: "任务已更新" });
                    }
                    return Boolean(result);
                  })}
                />
              ) : null}
            </aside>
          </>
        ) : null}
      </div>
      {deleteTarget ? (
        <CatalystAlertDialog.Root onOpenChange={(open) => { if (!open) setDeleteTarget(null); }} open>
          <CatalystAlertDialog.Portal>
            <CatalystAlertDialog.Viewport className="dialog-backdrop">
              <CatalystAlertDialog.Popup className="thread-action-dialog" finalFocus={deleteTriggerRef} initialFocus={deleteCancelRef}>
                <CatalystAlertDialog.Title>删除「{deleteTarget.title}」？</CatalystAlertDialog.Title>
                <CatalystAlertDialog.Description>
                  该任务将被永久删除，且无法恢复。{deleteChildCount ? `将同时删除它的 ${deleteChildCount} 个子任务。` : ""}
                </CatalystAlertDialog.Description>
                <div className="dialog-actions">
                  <button className="secondary-button" onClick={() => setDeleteTarget(null)} ref={deleteCancelRef} type="button">取消</button>
                  <button className="primary-button" onClick={() => { setDeleteTarget(null); deleteItem(deleteTarget); }} type="button">确认删除</button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}
      {toast ? <div aria-live="polite" className="todo-toast"><span>{toast.message}</span>{toast.undo ? <button onClick={() => undoLastChange(toast.undo!)} type="button">撤销</button> : null}</div> : null}
    </CatalystTabs.Root>
  );
}
