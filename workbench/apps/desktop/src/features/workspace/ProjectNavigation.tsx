// Boundary: Workbench Renderer project navigation; never mutates project folders or Runtime state directly.

import {
  ChevronDown,
  ChevronRight,
  FolderClosed,
  MoreHorizontal,
  Plus,
  SquarePen,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import type {
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  TaskArchiveStrategy,
  TaskResource,
  ThreadDisplayMetadata,
  ThreadResource,
} from "../../local-backend/contracts";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { ConversationGroupDialog } from "./groups/ConversationGroupDialog";
import { ConversationGroupTree } from "./groups/ConversationGroupTree";
import {
  allocateColorSlot,
  readGroupPreferences,
  type ProjectGroupPreferences,
  writeGroupPreferences,
} from "./groups/group-preferences";
import { draggedThreadId, THREAD_DRAG_TYPE } from "./groups/group-dnd";
import {
  type ProjectCollapseSettings,
  readProjectCollapseSettings,
  writeProjectCollapseSettings,
} from "./project-collapse-settings";
import { ProjectActionDialog } from "./ProjectActionDialog";
import { readPinnedProjectIds, writePinnedProjectIds } from "./project-pin-settings";
import { NavItemInfoCard } from "./NavItemInfoCard";
import { useHoverInfoCard } from "./useHoverInfoCard";
import {
  NAVIGATION_DRAG_TYPE,
  readNavigationDrag,
  writeNavigationDrag,
} from "./navigation-dnd";
import { mergeManualOrder, moveIdBefore } from "./navigation-order";

type MaybePromise<T = unknown> = Promise<T> | T;

/**
 * Turns the failure App.tsx encodes into `empty_project_<code>` back into a sentence
 * that names what actually went wrong.
 *
 * createEmptyProject (electron/empty-project.mjs) already separates four causes, and
 * every one of them points somewhere different: a duplicate folder is neither an
 * illegal name nor a permission problem. Reporting them as one "check the name or the
 * Downloads permissions" line sent a user hunting through folder permissions for a
 * project they had simply created once already.
 */
export function emptyProjectFailureMessage(error: unknown): string {
  const code = error instanceof Error ? error.message.replace(/^empty_project_/u, "") : "";
  switch (code) {
    case "already_exists":
      return "下载文件夹里已经有同名文件夹，请换一个名称。";
    case "invalid_name":
      return "项目名称不能包含 < > : \" / \\ | ? *，也不能以空格或句点结尾。";
    case "filesystem_denied":
      return "没有写入下载文件夹的权限，请检查该文件夹的权限设置。";
    default:
      return "创建失败，请重试。";
  }
}

export function ProjectNavigation({
  accountId,
  activeThreadId,
  onArchiveGroup,
  onArchiveThread,
  onCreateGroup,
  onDeleteThread,
  onForkThread,
  onMoveThread,
  onNewThreadAt,
  onArchiveProject,
  onRemoveProject,
  onRenameProject,
  onRelinkProject,
  onShowProjectInFolder,
  onOpenProject,
  onCreateEmptyProject,
  onRenameGroup,
  onRenameThread,
  onRollbackLastTurn,
  onSelectThread,
  onSetThreadPinned,
  placements,
  manualProjectOrder,
  onProjectOrderChange,
  projectOrder,
  projects,
  projectRootFailures = {},
  projectRootStatus = {},
  protectedThreadIds = EMPTY_PROTECTED_THREAD_IDS,
  unreadThreadIds = EMPTY_PROTECTED_THREAD_IDS,
  tasksByProject,
  threadOrder,
  threadMetadata = {},
  threads,
}: {
  accountId?: string;
  activeThreadId: string | null;
  onArchiveGroup: (groupId: string, strategy: TaskArchiveStrategy) => MaybePromise;
  onArchiveThread?: (threadId: string) => MaybePromise;
  onCreateGroup?: (projectId: string, parentGroupId: string | null, title: string) => MaybePromise<TaskResource>;
  onDeleteThread: (threadId: string) => void;
  onForkThread?: (threadId: string) => MaybePromise;
  onMoveThread: (threadId: string, target: PlacementTarget) => MaybePromise;
  onNewThreadAt: (target: PlacementTarget) => void;
  onArchiveProject: (projectId: string) => MaybePromise;
  onRemoveProject: (projectId: string) => MaybePromise;
  onRenameProject: (projectId: string, name: string) => MaybePromise;
  onRelinkProject?: (project: ProjectResource) => MaybePromise;
  onShowProjectInFolder: (project: ProjectResource) => MaybePromise;
  onOpenProject?: () => void;
  onCreateEmptyProject?: (name: string) => MaybePromise;
  onRenameGroup: (groupId: string, title: string) => MaybePromise;
  onRenameThread?: (threadId: string, name: string) => MaybePromise;
  onRollbackLastTurn?: (threadId: string) => MaybePromise;
  onSelectThread: (threadId: string) => void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => MaybePromise;
  placements: Record<string, PlacementResource>;
  manualProjectOrder?: string[];
  onProjectOrderChange?: (projectIds: string[]) => void;
  projectOrder: string[];
  projects: Record<string, ProjectResource>;
  projectRootFailures?: Record<string, AppFailure>;
  projectRootStatus?: Record<string, "checking" | "available" | "unavailable">;
  protectedThreadIds?: ReadonlySet<string>;
  unreadThreadIds?: ReadonlySet<string>;
  tasksByProject: Record<string, TaskResource[]>;
  threadOrder: string[];
  threadMetadata?: Record<string, ThreadDisplayMetadata>;
  threads: Record<string, ThreadResource>;
}) {
  const [collapse, setCollapse] = useState(() => readProjectCollapseSettings(accountId));
  const [pinnedProjectIds, setPinnedProjectIds] = useState(() => readPinnedProjectIds(accountId));
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [emptyProjectDialogOpen, setEmptyProjectDialogOpen] = useState(false);
  const [emptyProjectName, setEmptyProjectName] = useState("");
  const [emptyProjectBusy, setEmptyProjectBusy] = useState(false);
  const [emptyProjectError, setEmptyProjectError] = useState<AppFailure | null>(null);
  const [projectActionFailure, setProjectActionFailure] = useState<AppFailure | null>(null);
  const projectActionGeneration = useRef(0);
  const [navigationExpanded, setNavigationExpanded] = useState(true);
  const activeTarget = activeThreadId ? placements[activeThreadId]?.target : undefined;
  const activeProjectId = activeTarget && activeTarget.type !== "temporary"
    ? activeTarget.projectId
    : null;
  const activeProjectRootFailure = activeProjectId
    ? projectRootFailures[activeProjectId] ?? null
    : null;
  const projectContextKey = projectOrder.filter((projectId) => projects[projectId])
    .map((projectId) => `${projectId}:${projects[projectId]!.root}`).join("|");
  useEffect(() => {
    setCollapse(readProjectCollapseSettings(accountId));
    setPinnedProjectIds(readPinnedProjectIds(accountId));
  }, [accountId]);
  useEffect(() => {
    projectActionGeneration.current += 1;
    setProjectActionFailure(null);
  }, [projectContextKey]);
  const createEmpty = async (event: FormEvent) => {
    event.preventDefault();
    const name = emptyProjectName.trim();
    if (!name || !onCreateEmptyProject || emptyProjectBusy) return;
    setEmptyProjectBusy(true);
    setEmptyProjectError(null);
    try {
      await onCreateEmptyProject(name);
      setEmptyProjectName("");
      setEmptyProjectDialogOpen(false);
    } catch (error) {
      recordFailure("project.create-empty", error);
      setEmptyProjectError(toAppFailure(error, {
        status: null,
        code: "empty_project_create_failed",
        message: emptyProjectFailureMessage(error),
        action: "请检查项目名称和下载文件夹权限后重试。",
        retryable: true,
        diagnostic: null,
      }));
    } finally {
      setEmptyProjectBusy(false);
    }
  };
  const updateCollapse = (
    update: (current: ProjectCollapseSettings) => ProjectCollapseSettings,
  ) => {
    setCollapse((current) => {
      const next = update(current);
      const sanitized = {
        ...next,
        collapsedProjectIds: new Set(
          [...next.collapsedProjectIds].filter((projectId) =>
            projectOrder.includes(projectId)),
        ),
      };
      writeProjectCollapseSettings(sanitized, accountId);
      return sanitized;
    });
  };
  const toggleProject = (projectId: string) => {
    updateCollapse((current) => {
      const collapsedProjectIds = new Set(current.collapsedProjectIds);
      if (collapsedProjectIds.has(projectId)) collapsedProjectIds.delete(projectId);
      else collapsedProjectIds.add(projectId);
      return { ...current, collapsedProjectIds };
    });
  };
  const togglePinned = (projectId: string) => {
    setPinnedProjectIds((current) => {
      const next = new Set([...current].filter((id) => projectOrder.includes(id)));
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      writePinnedProjectIds(next, accountId);
      return next;
    });
  };
  const baseProjectIds = mergeManualOrder(manualProjectOrder, projectOrder);
  const orderedProjectIds = [...baseProjectIds].sort((left, right) =>
    Number(pinnedProjectIds.has(right)) - Number(pinnedProjectIds.has(left)),
  );
  const reorderProject = (sourceProjectId: string, targetProjectId: string) => {
    const next = moveIdBefore(orderedProjectIds, sourceProjectId, targetProjectId);
    if (next !== orderedProjectIds) onProjectOrderChange?.(next);
  };
  return (
    <section aria-label="projects" className="project-navigation" role="group">
      <header className="rail-section-header">
        <h2 aria-label="项目" className="rail-section-title">
          <button
            aria-expanded={navigationExpanded}
            aria-label={`${navigationExpanded ? "收起" : "展开"}项目列表`}
            className="rail-section-toggle"
            onClick={() => setNavigationExpanded((current) => !current)}
            type="button"
          >
            <span>项目</span>
            {navigationExpanded
              ? <ChevronDown aria-hidden="true" size={13} />
              : <ChevronRight aria-hidden="true" size={13} />}
          </button>
        </h2>
        <CatalystMenu.Root onOpenChange={setAddMenuOpen} open={addMenuOpen}>
          <span className="project-add-control">
          <CatalystMenu.Trigger
            aria-label="添加项目"
            className="rail-icon-button"
            disabled={!onOpenProject && !onCreateEmptyProject}
          >
            <Plus aria-hidden="true" size={14} />
          </CatalystMenu.Trigger>
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner align="end" sideOffset={4}>
              <CatalystMenu.Popup aria-label="添加项目方式" className="group-menu">
              <CatalystMenu.Item
                disabled={!onOpenProject}
                onClick={() => {
                  onOpenProject?.();
                }}
              >已有文件夹
              </CatalystMenu.Item>
              <CatalystMenu.Item
                disabled={!onCreateEmptyProject}
                onClick={() => {
                  setEmptyProjectError(null);
                  setEmptyProjectDialogOpen(true);
                }}
              >新建空项目</CatalystMenu.Item>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
          </span>
        </CatalystMenu.Root>
      </header>
      {projectActionFailure ? (
        <ErrorNotice compact context="项目操作失败" failure={projectActionFailure} />
      ) : null}
      {activeProjectRootFailure ? (
        <ErrorNotice compact context="项目目录不可用" failure={activeProjectRootFailure} />
      ) : null}
      {emptyProjectDialogOpen ? (
        <CatalystDialog.Root
          onOpenChange={(open) => {
            if (!open && !emptyProjectBusy) setEmptyProjectDialogOpen(false);
          }}
          open
        >
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport className="project-create-backdrop">
              <CatalystDialog.Popup
                className="project-create-dialog"
                render={<form onSubmit={(event) => void createEmpty(event)} />}
              >
            <CatalystDialog.Title>新建空项目</CatalystDialog.Title>
            <CatalystDialog.Description>项目将创建在下载文件夹。</CatalystDialog.Description>
            <label>
              项目名称
              <input
                aria-label="项目名称"
                autoFocus
                disabled={emptyProjectBusy}
                onChange={(event) => setEmptyProjectName(event.target.value)}
                value={emptyProjectName}
              />
            </label>
            {emptyProjectError ? (
              <ErrorNotice compact context="创建空项目失败" failure={emptyProjectError} />
            ) : null}
            <div className="project-create-actions">
              <button
                disabled={emptyProjectBusy}
                onClick={() => {
                  setEmptyProjectError(null);
                  setEmptyProjectDialogOpen(false);
                }}
                type="button"
              >取消</button>
              <button disabled={emptyProjectBusy || !emptyProjectName.trim()} type="submit">
                创建空项目
              </button>
            </div>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      ) : null}
      {navigationExpanded ? <div className="project-tree">
        {orderedProjectIds.map((projectId) => {
          const project = projects[projectId];
          if (!project) return null;
          return (
            <ProjectTreeSection
              accountId={accountId}
              activeThreadId={activeThreadId}
              key={project.id}
              onArchiveGroup={onArchiveGroup}
              onArchiveThread={onArchiveThread}
              onCreateGroup={onCreateGroup}
              onDeleteThread={onDeleteThread}
              onForkThread={onForkThread}
              onMoveThread={onMoveThread}
              onNewThreadAt={onNewThreadAt}
              onArchiveProject={onArchiveProject}
              onRemoveProject={onRemoveProject}
              onRenameProject={onRenameProject}
              onRelinkProject={onRelinkProject}
              onReorderProject={reorderProject}
              onShowProjectInFolder={(project) => {
                const generation = ++projectActionGeneration.current;
                setProjectActionFailure(null);
                return (async () => onShowProjectInFolder(project))().catch((error) => {
                  recordFailure("project.show-in-folder", error);
                  if (projectActionGeneration.current !== generation) return;
                  setProjectActionFailure(toAppFailure(error, {
                    status: null,
                    code: "project_show_failed",
                    message: "无法在文件夹中显示项目。",
                    action: "请检查项目目录后重试。",
                    retryable: true,
                    diagnostic: null,
                  }));
                });
              }}
              pinned={pinnedProjectIds.has(project.id)}
              onTogglePinned={() => togglePinned(project.id)}
              onRenameGroup={onRenameGroup}
              onRenameThread={onRenameThread}
              onRollbackLastTurn={onRollbackLastTurn}
              onSelectThread={onSelectThread}
              onSetThreadPinned={onSetThreadPinned}
              placements={placements}
              project={project}
              rootStatus={projectRootStatus[project.id]}
              expanded={!collapse.collapsedProjectIds.has(project.id)}
              onToggle={() => toggleProject(project.id)}
              protectedThreadIds={protectedThreadIds}
              unreadThreadIds={unreadThreadIds}
              tasks={tasksByProject[project.id] ?? []}
              threadOrder={threadOrder}
              threadMetadata={threadMetadata}
              threads={threads}
            />
          );
        })}
        {projectOrder.length === 0 ? (
          <p className="rail-empty">暂无项目</p>
        ) : null}
      </div> : null}
    </section>
  );
}
function ProjectTreeSection({
  accountId,
  activeThreadId,
  onArchiveGroup,
  onArchiveThread,
  onCreateGroup,
  onDeleteThread,
  onForkThread,
  onMoveThread,
  onNewThreadAt,
  onArchiveProject,
  onRemoveProject,
  onRenameProject,
  onRelinkProject,
  onReorderProject,
  onShowProjectInFolder,
  onRenameGroup,
  onRenameThread,
  onRollbackLastTurn,
  onSelectThread,
  onSetThreadPinned,
  pinned,
  onTogglePinned,
  placements,
  project,
  rootStatus,
  expanded,
  onToggle,
  protectedThreadIds,
  unreadThreadIds,
  tasks,
  threadOrder,
  threadMetadata,
  threads,
}: {
  accountId?: string;
  activeThreadId: string | null;
  onArchiveGroup: (groupId: string, strategy: TaskArchiveStrategy) => MaybePromise;
  onArchiveThread?: (threadId: string) => MaybePromise;
  onCreateGroup?: (projectId: string, parentGroupId: string | null, title: string) => MaybePromise<TaskResource>;
  onDeleteThread: (threadId: string) => void;
  onForkThread?: (threadId: string) => MaybePromise;
  onMoveThread: (threadId: string, target: PlacementTarget) => MaybePromise;
  onNewThreadAt: (target: PlacementTarget) => void;
  onArchiveProject: (projectId: string) => MaybePromise;
  onRemoveProject: (projectId: string) => MaybePromise;
  onRenameProject: (projectId: string, name: string) => MaybePromise;
  onRelinkProject?: (project: ProjectResource) => MaybePromise;
  onReorderProject?: (sourceProjectId: string, targetProjectId: string) => void;
  onShowProjectInFolder: (project: ProjectResource) => MaybePromise;
  onRenameGroup: (groupId: string, title: string) => MaybePromise;
  onRenameThread?: (threadId: string, name: string) => MaybePromise;
  onRollbackLastTurn?: (threadId: string) => MaybePromise;
  onSelectThread: (threadId: string) => void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => MaybePromise;
  pinned: boolean;
  onTogglePinned: () => void;
  placements: Record<string, PlacementResource>;
  project: ProjectResource;
  rootStatus?: "checking" | "available" | "unavailable";
  expanded: boolean;
  onToggle: () => void;
  protectedThreadIds: ReadonlySet<string>;
  unreadThreadIds: ReadonlySet<string>;
  tasks: TaskResource[];
  threadOrder: string[];
  threadMetadata: Record<string, ThreadDisplayMetadata>;
  threads: Record<string, ThreadResource>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [dialog, setDialog] = useState<"archive" | "remove" | "rename" | null>(null);
  const infoCard = useHoverInfoCard();
  const conversationCount = Object.values(placements).filter((placement) => {
    const target = placement.target;
    return target.type !== "temporary" && target.projectId === project.id;
  }).length;
  const [groupPreferences, setGroupPreferences] = useState<ProjectGroupPreferences>(() =>
    readGroupPreferences(accountId).projects[project.id] ?? {
      collapsedGroupIds: [],
      colorSlotsByGroupId: {},
    },
  );
  useEffect(() => {
    setGroupPreferences(readGroupPreferences(accountId).projects[project.id] ?? {
      collapsedGroupIds: [],
      colorSlotsByGroupId: {},
    });
  }, [accountId, project.id]);
  const updateGroupPreferences = (next: ProjectGroupPreferences): boolean => {
    setGroupPreferences(next);
    const settings = readGroupPreferences(accountId);
    settings.projects[project.id] = next;
    return writeGroupPreferences(settings, accountId);
  };
  const dropAtRoot = (event: DragEvent<HTMLDivElement>) => {
    const navigationDrag = readNavigationDrag(event);
    if (navigationDrag?.kind === "project" && onReorderProject) {
      event.preventDefault();
      event.stopPropagation();
      onReorderProject(navigationDrag.id, project.id);
      return;
    }
    const threadId = draggedThreadId(event);
    if (!threadId || protectedThreadIds.has(threadId)) return;
    event.preventDefault();
    event.stopPropagation();
    void onMoveThread(threadId, { type: "projectRoot", projectId: project.id });
  };
  const handleProjectRootDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (
      event.dataTransfer.types?.includes(THREAD_DRAG_TYPE)
      || event.dataTransfer.types?.includes(NAVIGATION_DRAG_TYPE)
    ) event.preventDefault();
  };
  return (
    <section
      aria-label={project.name}
      className="project-tree-group"
      draggable
      onDragOver={handleProjectRootDragOver}
      onDragStart={(event) => {
        const draggedElement = event.target instanceof Element
          ? event.target.closest<HTMLElement>('[draggable="true"]')
          : null;
        if (draggedElement && draggedElement !== event.currentTarget) return;
        event.dataTransfer.effectAllowed = "move";
        writeNavigationDrag(event, { kind: "project", id: project.id });
      }}
      onDrop={dropAtRoot}
      role="group"
    >
      <div
        className="project-tree-label"
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
        onDragOver={handleProjectRootDragOver}
        onDrop={dropAtRoot}
        {...infoCard.handlers}
      >
        <button
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}项目 ${project.name}`}
          className="project-collapse-button project-root-collapse"
          onClick={onToggle}
          type="button"
        >
          <FolderClosed aria-hidden="true" size={14} />
          <span>{project.name}</span>
          {rootStatus === "unavailable" ? (
            <span className="project-path-unavailable">路径不可用</span>
          ) : null}
        </button>
        <button
          aria-label={`在 ${project.name} 中新建对话`}
          className="group-action-button project-group-create"
          onClick={() => onNewThreadAt({ type: "projectRoot", projectId: project.id })}
          type="button"
        >
          <SquarePen aria-hidden="true" size={13} />
        </button>
        <button
          aria-label={`在 ${project.name} 中新建分组`}
          className="group-action-button project-group-create"
          disabled={!onCreateGroup}
          onClick={() => setCreateGroupOpen(true)}
          type="button"
        >
          <Plus aria-hidden="true" size={13} />
        </button>
        <CatalystMenu.Root onOpenChange={setMenuOpen} open={menuOpen}>
          <CatalystMenu.Trigger
          aria-label={`${project.name} 的项目操作`}
          className="group-action-button project-group-create"
        >
          <MoreHorizontal aria-hidden="true" size={14} />
          </CatalystMenu.Trigger>
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner align="end" sideOffset={4}>
              <CatalystMenu.Popup
                aria-label={`${project.name} 项目操作`}
                className="group-menu project-menu"
              >
            <CatalystMenu.Item onClick={onTogglePinned}>
              {pinned ? "取消置顶" : "置顶项目"}
            </CatalystMenu.Item>
            <CatalystMenu.Item onClick={() => void onShowProjectInFolder(project)}>
              在文件夹中显示
            </CatalystMenu.Item>
            {rootStatus === "unavailable" && onRelinkProject ? (
              <CatalystMenu.Item onClick={() => void onRelinkProject(project)}>
                重新定位文件夹
              </CatalystMenu.Item>
            ) : null}
            <CatalystMenu.Item onClick={() => setDialog("rename")}>
              重命名项目
            </CatalystMenu.Item>
            <CatalystMenu.Item onClick={() => setDialog("archive")}>
              归档对话
            </CatalystMenu.Item>
            <CatalystMenu.Item onClick={() => setDialog("remove")}>
              移除项目
            </CatalystMenu.Item>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
      </div>
      <NavItemInfoCard
        anchorRect={infoCard.anchorRect}
        kind="project"
        open={infoCard.open}
        rows={[
          { label: `${conversationCount} 个对话串` },
          { label: project.root, muted: true },
        ]}
        title={project.name}
      />
      {createGroupOpen && onCreateGroup ? (
        <ConversationGroupDialog
          initialColorSlot={allocateColorSlot(
            `new:${project.id}`,
            Object.values(groupPreferences.colorSlotsByGroupId),
          )}
          mode="create"
          onCancel={() => setCreateGroupOpen(false)}
          onCreate={async (title, colorSlot) => {
            const created = await onCreateGroup(project.id, null, title);
            updateGroupPreferences({
              ...groupPreferences,
              colorSlotsByGroupId: {
                ...groupPreferences.colorSlotsByGroupId,
                [created.id]: colorSlot,
              },
            });
            setCreateGroupOpen(false);
          }}
        />
      ) : null}
      {dialog ? <ProjectActionDialog
        action={dialog}
        onCancel={() => setDialog(null)}
        onConfirm={async (value) => {
          if (dialog === "rename" && value) {
            await onRenameProject(project.id, value);
            return;
          }
          if (dialog === "archive") await onArchiveProject(project.id);
          if (dialog === "remove") await onRemoveProject(project.id);
          setDialog(null);
        }}
        project={project}
      /> : null}
      {expanded ? <ConversationGroupTree
        accountId={accountId}
        activeThreadId={activeThreadId}
        onArchiveGroup={onArchiveGroup}
        onArchiveThread={onArchiveThread}
        onDeleteThread={onDeleteThread}
        onForkThread={onForkThread}
        onMoveThread={onMoveThread}
        onNewThread={(groupId) => onNewThreadAt({
          type: "task",
          projectId: project.id,
          taskId: groupId,
        })}
        onRenameGroup={onRenameGroup}
        onRenameThread={onRenameThread}
        onRollbackLastTurn={onRollbackLastTurn}
        onSelectThread={onSelectThread}
        onSetThreadPinned={onSetThreadPinned}
        placements={placements}
        preferences={groupPreferences}
        projectId={project.id}
        onPreferencesChange={updateGroupPreferences}
        protectedThreadIds={protectedThreadIds}
        unreadThreadIds={unreadThreadIds}
        tasks={tasks}
        threadOrder={threadOrder}
        threadMetadata={threadMetadata}
        threads={threads}
      /> : null}
    </section>
  );
}
const EMPTY_PROTECTED_THREAD_IDS: ReadonlySet<string> = new Set();
