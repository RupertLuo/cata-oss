// Boundary: primary rail sections; composes product, history, project, and task navigation.

import {
  ChevronDown,
  Library,
  Package2,
  NotebookPen,
  House,
  Plus,
  Presentation,
  SquareCheckBig,
  Zap,
} from "lucide-react";
import {
  useMemo,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import type {
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  TaskArchiveStrategy,
  TaskResource,
  ThreadDisplayMetadata,
  ThreadResource,
  ThreadStartOrigin,
} from "../../local-backend/contracts";
import { TooltipButton } from "../../ui/patterns/tooltip-button/TooltipButton";
import { ConversationHistorySection } from "../workspace/ConversationHistorySection";
import { buildConversationNavigation } from "../workspace/conversation-navigation";
import {
  ConversationThreadRow,
  type ConversationGroupCallbacks,
} from "../workspace/groups/ConversationGroupRow";
import {
  draggedThreadId,
  THREAD_DRAG_TYPE,
} from "../workspace/groups/group-dnd";
import { ProjectNavigation } from "../workspace/ProjectNavigation";
import { useDropActiveReset } from "../common/useDropActiveReset";
import { ReorderableRailSection } from "./ReorderableRailSection";
import { useNavigationOrder } from "./useNavigationOrder";

const EMPTY_THREAD_IDS: ReadonlySet<string> = new Set();

export interface NavigationRailPrimarySectionsProps {
  accountId?: string;
  activeThreadId: string | null;
  onArchiveGroup?: (groupId: string, strategy: TaskArchiveStrategy) => unknown;
  onArchiveProject?: (projectId: string) => unknown;
  onArchiveThread?: (threadId: string) => unknown;
  onCreateGroup?: (
    projectId: string,
    parentGroupId: string | null,
    title: string,
  ) => Promise<TaskResource> | TaskResource;
  onCreateEmptyProject?: (name: string) => Promise<unknown> | unknown;
  onDeleteThread(threadId: string): void;
  onForkThread?: (threadId: string) => unknown;
  onMoveThread?: (threadId: string, target: PlacementTarget) => unknown;
  onNewThread(origin?: ThreadStartOrigin, placement?: PlacementTarget): void;
  onOpenMeetingMinutes?: () => void;
  onOpenPptPro?: () => void;
  onOpenProject?: () => void;
  onOpenQuickStart?: () => void;
  onOpenIntegrations?: () => void;
  integrationsActive?: boolean;
  onOpenResearchRepository?: () => void;
  onOpenSelectedChannel?: () => void;
  selectedChannelActive?: boolean;
  onOpenLibrary?: () => void;
  libraryActive?: boolean;
  onOpenTodos?: () => void;
  onRelinkProject?: (project: ProjectResource) => unknown;
  onRemoveProject?: (projectId: string) => unknown;
  onRenameGroup?: (groupId: string, title: string) => unknown;
  onRenameProject?: (projectId: string, name: string) => unknown;
  onRenameThread?: (threadId: string, name: string) => unknown;
  onRollbackLastTurn?: (threadId: string) => unknown;
  onSelectThread(threadId: string): void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => unknown;
  onShowProjectInFolder?: (project: ProjectResource) => unknown;
  onUnarchiveThread?: (threadId: string) => unknown;
  placements: Record<string, PlacementResource>;
  projectOrder: string[];
  projects: Record<string, ProjectResource>;
  projectRootFailures?: Record<string, AppFailure>;
  projectRootStatus?: Record<string, "checking" | "available" | "unavailable">;
  protectedThreadIds?: ReadonlySet<string>;
  readOnly?: boolean;
  /** `threadOrder` is a search result, so an empty list does not mean there are no tasks. */
  searchActive?: boolean;
  tasksByProject: Record<string, TaskResource[]>;
  threadMetadata?: Record<string, ThreadDisplayMetadata>;
  threadOrder: string[];
  threads: Record<string, ThreadResource>;
  unreadThreadIds?: ReadonlySet<string>;
  todoCount?: number;
  todosActive?: boolean;
}

export function NavigationRailPrimarySections({
  accountId,
  activeThreadId,
  onArchiveGroup,
  onArchiveProject,
  onArchiveThread,
  onCreateGroup,
  onCreateEmptyProject,
  onDeleteThread,
  onForkThread,
  onMoveThread,
  onNewThread,
  onOpenMeetingMinutes,
  onOpenPptPro,
  onOpenProject,
  onOpenQuickStart,
  onOpenIntegrations,
  integrationsActive = false,
  onOpenResearchRepository,
  onOpenSelectedChannel,
  selectedChannelActive = false,
  onOpenTodos,
  onRelinkProject,
  onRemoveProject,
  onRenameGroup,
  onRenameProject,
  onRenameThread,
  onRollbackLastTurn,
  onSelectThread,
  onSetThreadPinned,
  onShowProjectInFolder,
  onUnarchiveThread,
  placements,
  projectOrder,
  projects,
  projectRootFailures = {},
  projectRootStatus = {},
  protectedThreadIds = EMPTY_THREAD_IDS,
  readOnly = false,
  searchActive = false,
  tasksByProject,
  threadMetadata = {},
  threadOrder,
  threads,
  unreadThreadIds = EMPTY_THREAD_IDS,
  todoCount = 0,
  todosActive = false,
}: NavigationRailPrimarySectionsProps) {
  const [tasksShowAll, setTasksShowAll] = useState(false);
  const [tasksCollapsed, setTasksCollapsed] = useState(false);
  const [tasksDropActive, setTasksDropActive] = useState(false);
  useDropActiveReset(tasksDropActive, setTasksDropActive);
  const navigation = useMemo(() => buildConversationNavigation({
    activeThreadId,
    placements,
    threadOrder,
    threads,
  }), [activeThreadId, placements, threadOrder, threads]);
  const {
    orderedNavigation,
    primarySectionOrder,
    reorderPrimarySection,
    reorderScopedThread,
    setProjectOrder,
    settings,
  } = useNavigationOrder(navigation, threads, threadMetadata, accountId);
  const allGroups = useMemo(
    () => Object.values(tasksByProject).flat().filter((task) => task.archivedAt === null),
    [tasksByProject],
  );
  const threadCallbacks: ConversationGroupCallbacks = {
    isThreadUnread: (threadId) => unreadThreadIds.has(threadId),
    isThreadProtected: (threadId) => protectedThreadIds.has(threadId),
    onArchiveGroup: onArchiveGroup ?? (() => undefined),
    onArchiveThread,
    onDeleteThread,
    onForkThread,
    onMoveThread,
    onRenameGroup: onRenameGroup ?? (() => undefined),
    onRenameThread,
    onRollbackLastTurn,
    onSelectThread,
    onSetThreadPinned,
    onUnarchiveThread,
  };
  const renderNestedThreadRow = (
    threadId: string,
    scope?: "quickstart" | "meeting" | "tasks",
    currentIds: string[] = [],
  ) => (
    <ConversationThreadRow
      active={activeThreadId === threadId}
      allGroups={allGroups}
      callbacks={threadCallbacks}
      key={threadId}
      level={2}
      onReorderThread={scope
        ? (sourceId, targetId) => reorderScopedThread(
            scope,
            currentIds,
            sourceId,
            targetId,
          )
        : undefined}
      pinned={threadMetadata[threadId]?.pinned === true}
      thread={threads[threadId]}
    />
  );
  const handleTasksDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types?.includes(THREAD_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setTasksDropActive(true);
  };
  const handleTasksDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setTasksDropActive(false);
  };
  const moveToTasks = (event: ReactDragEvent<HTMLElement>) => {
    const threadId = draggedThreadId(event);
    setTasksDropActive(false);
    if (!threadId || protectedThreadIds.has(threadId)) return;
    event.preventDefault();
    event.stopPropagation();
    void onMoveThread?.(threadId, { type: "temporary" });
  };
  const primarySections = {
    selectedChannel: null,
    researchRepository: null,
    quickstart: (
      <ConversationHistorySection
        history={orderedNavigation.quickstart}
        icon={Zap}
        label="快速启动"
        expandOnHistoryChange
        onOpen={() => onOpenQuickStart?.()}
        renderRow={(id) => renderNestedThreadRow(
          id,
          "quickstart",
          orderedNavigation.quickstart.all,
        )}
      />
    ),
    integrations: (
      <button aria-current={integrationsActive ? "page" : undefined} className={`rail-feature-button${integrationsActive ? " is-active" : ""}`} disabled={!onOpenIntegrations} onClick={onOpenIntegrations} type="button">
        <Package2 aria-hidden="true" size={16} />技能库
      </button>
    ),
    meeting: (
      <ConversationHistorySection
        history={orderedNavigation.meeting}
        icon={NotebookPen}
        label="会议纪要"
        onOpen={() => onOpenMeetingMinutes?.()}
        renderRow={(id) => renderNestedThreadRow(
          id,
          "meeting",
          orderedNavigation.meeting.all,
        )}
      />
    ),
    pptPro: (
      <ConversationHistorySection
        history={orderedNavigation.pptPro}
        icon={Presentation}
        label="PPT Pro"
        labelContent={<>PPT <span className="metal-word">Pro</span></>}
        onOpen={() => onOpenPptPro?.()}
        renderRow={(id) => renderNestedThreadRow(id)}
      />
    ),
    library: null,
    todos: (
      <button
        className={`rail-feature-button${todosActive ? " is-active" : ""}`}
        disabled={!onOpenTodos}
        onClick={onOpenTodos}
        type="button"
      >
        <SquareCheckBig aria-hidden="true" size={16} />
        待办
        {todoCount > 0 ? <span className="rail-feature-count">{todoCount}</span> : null}
      </button>
    ),
    projects: (
      <ProjectNavigation
        accountId={accountId}
        activeThreadId={activeThreadId}
        manualProjectOrder={settings.projectOrder}
        onArchiveGroup={onArchiveGroup ?? (() => undefined)}
        onArchiveProject={onArchiveProject ?? (() => undefined)}
        onArchiveThread={onArchiveThread}
        onCreateGroup={onCreateGroup}
        onCreateEmptyProject={onCreateEmptyProject}
        onDeleteThread={onDeleteThread}
        onForkThread={onForkThread}
        onMoveThread={onMoveThread ?? (() => undefined)}
        onNewThreadAt={(target) => onNewThread({ type: "standard" }, target)}
        onOpenProject={onOpenProject}
        onProjectOrderChange={setProjectOrder}
        onRelinkProject={onRelinkProject}
        onRemoveProject={onRemoveProject ?? (() => undefined)}
        onRenameGroup={onRenameGroup ?? (() => undefined)}
        onRenameProject={onRenameProject ?? (() => undefined)}
        onRenameThread={onRenameThread}
        onRollbackLastTurn={onRollbackLastTurn}
        onSelectThread={onSelectThread}
        onSetThreadPinned={onSetThreadPinned}
        onShowProjectInFolder={onShowProjectInFolder ?? (() => undefined)}
        placements={placements}
        projectOrder={projectOrder}
        projects={projects}
        projectRootFailures={projectRootFailures}
        projectRootStatus={projectRootStatus}
        protectedThreadIds={protectedThreadIds}
        tasksByProject={tasksByProject}
        threadMetadata={threadMetadata}
        threadOrder={threadOrder}
        threads={threads}
        unreadThreadIds={unreadThreadIds}
      />
    ),
    tasks: (
      <section
        aria-label="任务"
        className="conversation-task-section"
        data-drop-active={tasksDropActive || undefined}
        onDragLeave={handleTasksDragLeave}
        onDragOver={handleTasksDragOver}
        onDrop={moveToTasks}
      >
        <header className="rail-section-header">
          <h2 className="rail-section-title">
            <button
              aria-expanded={!tasksCollapsed}
              className="rail-section-toggle"
              onClick={() => setTasksCollapsed((value) => !value)}
              type="button"
            >
              任务
              <ChevronDown
                aria-hidden="true"
                className={`rail-section-chevron${tasksCollapsed ? " is-collapsed" : ""}`}
                size={13}
              />
            </button>
          </h2>
          <TooltipButton
            aria-label="在任务中新建任务"
            className="rail-icon-button"
            label="新建临时任务"
            disabled={readOnly}
            onClick={() => onNewThread(
              { type: "standard" },
              { type: "temporary" },
            )}
            type="button"
          >
            <Plus aria-hidden="true" size={14} />
          </TooltipButton>
        </header>
        {!tasksCollapsed ? (
          <div className="conversation-history-list">
            {!searchActive && orderedNavigation.tasks.all.length === 0 ? (
              <p className="rail-empty">暂无任务</p>
            ) : null}
            {(tasksShowAll
              ? orderedNavigation.tasks.all
              : orderedNavigation.tasks.collapsed)
              .map((id) => renderNestedThreadRow(
                id,
                "tasks",
                orderedNavigation.tasks.all,
              ))}
            {orderedNavigation.tasks.remaining > 0 ? (
              <button
                className="conversation-history-more"
                onClick={() => setTasksShowAll((current) => !current)}
                type="button"
              >
                {tasksShowAll
                  ? "收起"
                  : `展开更多 (${orderedNavigation.tasks.remaining})`}
              </button>
            ) : null}
          </div>
        ) : null}
      </section>
    ),
  } as const;

  return primarySectionOrder.filter(sectionId => sectionId !== "library").map((sectionId) => (
    <ReorderableRailSection
      id={sectionId}
      key={sectionId}
      kind="section"
      onReorder={reorderPrimarySection}
    >
      {primarySections[sectionId]}
    </ReorderableRailSection>
  ));
}
