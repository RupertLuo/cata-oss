// Boundary: Workbench Renderer grouping projection; moves only placement metadata through callbacks.

import { useEffect, useMemo, useState, type DragEvent } from "react";

import type {
  PlacementResource,
  PlacementTarget,
  TaskArchiveStrategy,
  TaskResource,
  ThreadDisplayMetadata,
  ThreadResource,
} from "../../../local-backend/contracts";
import { buildGroupTree } from "./buildGroupTree";
import {
  ConversationGroupRow,
  ConversationThreadRow,
  type ConversationGroupCallbacks,
} from "./ConversationGroupRow";
import {
  readGroupPreferences,
  stableColorSlot,
  type ProjectGroupPreferences,
  writeGroupPreferences,
} from "./group-preferences";
import { draggedThreadId, THREAD_DRAG_TYPE } from "./group-dnd";
import { NavItemInfoCard } from "../NavItemInfoCard";
import { useDropActiveReset } from "../../common/useDropActiveReset";
import { useHoverInfoCard } from "../useHoverInfoCard";
import {
  NAVIGATION_DRAG_TYPE,
  readNavigationDrag,
  writeNavigationDrag,
} from "../navigation-dnd";
import {
  mergeManualOrder,
  moveIdBefore,
  orderProjectConversationIds,
} from "../navigation-order";

const EMPTY_PROTECTED_THREAD_IDS: ReadonlySet<string> = new Set();
const UNGROUPED_PREFERENCE_ID = "__ungrouped__";
const EMPTY_PROJECT_PREFERENCES: ProjectGroupPreferences = {
  collapsedGroupIds: [],
  colorSlotsByGroupId: {},
};

export function ConversationGroupTree({
  accountId,
  activeThreadId,
  onArchiveGroup,
  onArchiveThread,
  onDeleteThread,
  onForkThread,
  onMoveThread,
  onNewThread,
  onPreferencesChange,
  onRenameGroup,
  onRenameThread,
  onRollbackLastTurn,
  onSelectThread,
  onSetThreadPinned,
  placements,
  preferences,
  projectId,
  protectedThreadIds = EMPTY_PROTECTED_THREAD_IDS,
  unreadThreadIds = EMPTY_PROTECTED_THREAD_IDS,
  tasks,
  threadOrder,
  threadMetadata = {},
  threads,
}: {
  accountId?: string;
  activeThreadId: string | null;
  onArchiveGroup: (groupId: string, strategy: TaskArchiveStrategy) => Promise<unknown> | unknown;
  onArchiveThread?: (threadId: string) => Promise<unknown> | unknown;
  onDeleteThread: (threadId: string) => void;
  onForkThread?: (threadId: string) => Promise<unknown> | unknown;
  onMoveThread?: (threadId: string, target: PlacementTarget) => Promise<unknown> | unknown;
  onNewThread: (groupId: string) => void;
  onPreferencesChange?: (preferences: ProjectGroupPreferences) => boolean;
  onRenameGroup: (groupId: string, title: string) => Promise<unknown> | unknown;
  onRenameThread?: (threadId: string, name: string) => Promise<unknown> | unknown;
  onRollbackLastTurn?: (threadId: string) => Promise<unknown> | unknown;
  onSelectThread: (threadId: string) => void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => Promise<unknown> | unknown;
  placements: Record<string, PlacementResource>;
  preferences?: ProjectGroupPreferences;
  projectId: string;
  protectedThreadIds?: ReadonlySet<string>;
  unreadThreadIds?: ReadonlySet<string>;
  tasks: TaskResource[];
  threadOrder: string[];
  threadMetadata?: Record<string, ThreadDisplayMetadata>;
  threads: Record<string, ThreadResource>;
}) {
  const storedPreferences = useMemo(
    () => readGroupPreferences(accountId).projects[projectId] ?? EMPTY_PROJECT_PREFERENCES,
    [accountId, projectId],
  );
  const [currentPreferences, setCurrentPreferences] = useState(preferences ?? storedPreferences);
  const [preferenceWarning, setPreferenceWarning] = useState(false);
  const [ungroupedDropActive, setUngroupedDropActive] = useState(false);
  useDropActiveReset(ungroupedDropActive, setUngroupedDropActive);
  const ungroupedInfoCard = useHoverInfoCard();
  useEffect(() => {
    setCurrentPreferences(preferences ?? storedPreferences);
  }, [preferences, storedPreferences]);

  const projection = useMemo(
    () => buildGroupTree({ projectId, tasks, placements, threadOrder }),
    [placements, projectId, tasks, threadOrder],
  );
  const ungroupedExpanded = !currentPreferences.collapsedGroupIds.includes(UNGROUPED_PREFERENCE_ID);
  const allGroups = useMemo(() => projection.groups.map((group) => group.task), [projection.groups]);
  const groupIds = useMemo(
    () => [...projection.groups.map((group) => group.task.id), UNGROUPED_PREFERENCE_ID],
    [projection.groups],
  );
  const orderedGroupIds = useMemo(
    () => mergeManualOrder(currentPreferences.groupOrder, groupIds),
    [currentPreferences.groupOrder, groupIds],
  );
  const groupsById = useMemo(
    () => new Map(projection.groups.map((group) => [group.task.id, group])),
    [projection.groups],
  );
  const callbacks: ConversationGroupCallbacks = {
    isThreadUnread: (threadId) => unreadThreadIds.has(threadId),
    onArchiveGroup,
    onArchiveThread,
    onDeleteThread,
    onForkThread,
    onMoveThread,
    onNewThread,
    onRenameGroup,
    onRenameThread,
    onRollbackLastTurn,
    onSelectThread,
    onSetThreadPinned,
    isThreadProtected: (threadId) => protectedThreadIds.has(threadId),
  };
  const updatePreferences = (next: ProjectGroupPreferences) => {
    setCurrentPreferences(next);
    let saved: boolean;
    if (onPreferencesChange) saved = onPreferencesChange(next);
    else {
      const settings = readGroupPreferences(accountId);
      settings.projects[projectId] = next;
      saved = writeGroupPreferences(settings, accountId);
    }
    setPreferenceWarning(!saved);
    return saved;
  };
  const moveToProjectRoot = (event: DragEvent<HTMLDivElement>) => {
    const navigationDrag = readNavigationDrag(event);
    if (navigationDrag?.kind === "group") {
      event.preventDefault();
      event.stopPropagation();
      setUngroupedDropActive(false);
      reorderGroup(navigationDrag.id, UNGROUPED_PREFERENCE_ID);
      return;
    }
    const threadId = draggedThreadId(event);
    setUngroupedDropActive(false);
    if (!threadId || protectedThreadIds.has(threadId)) return;
    event.preventDefault();
    event.stopPropagation();
    void onMoveThread?.(threadId, { type: "projectRoot", projectId });
  };
  const reorderGroup = (sourceGroupId: string, targetGroupId: string) => {
    const nextOrder = moveIdBefore(orderedGroupIds, sourceGroupId, targetGroupId);
    if (nextOrder === orderedGroupIds) return;
    updatePreferences({ ...currentPreferences, groupOrder: nextOrder });
  };
  const orderedThreads = (groupId: string, ids: string[]) => orderProjectConversationIds(
    ids,
    threads,
    currentPreferences.threadOrderByGroupId?.[groupId],
    threadMetadata,
  );
  const reorderThread = (groupId: string, currentIds: string[]) =>
    (sourceThreadId: string, targetThreadId: string) => {
      if (!currentIds.includes(sourceThreadId) || !currentIds.includes(targetThreadId)) return false;
      const nextOrder = moveIdBefore(currentIds, sourceThreadId, targetThreadId);
      if (nextOrder === currentIds) return true;
      updatePreferences({
        ...currentPreferences,
        threadOrderByGroupId: {
          ...currentPreferences.threadOrderByGroupId,
          [groupId]: nextOrder,
        },
      });
      return true;
    };

  return (
    <div aria-label="对话分组" className="conversation-group-tree" role="tree">
      {orderedGroupIds.map((groupId) => {
        if (groupId === UNGROUPED_PREFERENCE_ID) {
          const ungroupedThreadIds = orderedThreads(
            UNGROUPED_PREFERENCE_ID,
            projection.ungroupedThreadIds,
          );
          return (
            <div
              aria-expanded={ungroupedExpanded}
              aria-label={`未分组 ${ungroupedThreadIds.length}`}
              aria-level={1}
              className="conversation-group-item ungrouped-group"
              data-drop-active={ungroupedDropActive || undefined}
              data-group-kind="ungrouped"
              draggable
              key={UNGROUPED_PREFERENCE_ID}
              onDragLeave={() => setUngroupedDropActive(false)}
              onDragOver={(event) => {
                if (
                  !event.dataTransfer.types?.includes(THREAD_DRAG_TYPE)
                  && !event.dataTransfer.types?.includes(NAVIGATION_DRAG_TYPE)
                ) return;
                event.preventDefault();
                setUngroupedDropActive(true);
              }}
              onDragStart={(event) => {
                const draggedElement = event.target instanceof Element
                  ? event.target.closest<HTMLElement>('[draggable="true"]')
                  : null;
                if (draggedElement && draggedElement !== event.currentTarget) return;
                event.dataTransfer.effectAllowed = "move";
                writeNavigationDrag(event, {
                  kind: "group",
                  id: UNGROUPED_PREFERENCE_ID,
                });
              }}
              onDrop={moveToProjectRoot}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "ArrowLeft" && ungroupedExpanded) {
                  event.preventDefault();
                  updatePreferences({
                    ...currentPreferences,
                    collapsedGroupIds: [
                      ...currentPreferences.collapsedGroupIds,
                      UNGROUPED_PREFERENCE_ID,
                    ],
                  });
                }
                if (event.key === "ArrowRight" && !ungroupedExpanded) {
                  event.preventDefault();
                  updatePreferences({
                    ...currentPreferences,
                    collapsedGroupIds: currentPreferences.collapsedGroupIds.filter(
                      (id) => id !== UNGROUPED_PREFERENCE_ID,
                    ),
                  });
                }
              }}
              role="treeitem"
              tabIndex={0}
            >
              <div className="conversation-group-rail">
                <div className="conversation-group-row ungrouped-group-row" {...ungroupedInfoCard.handlers}>
                  <button
                    aria-expanded={ungroupedExpanded}
                    aria-label={`${ungroupedExpanded ? "折叠" : "展开"}未分组`}
                    className="conversation-group-toggle"
                    onClick={() => updatePreferences({
                      ...currentPreferences,
                      collapsedGroupIds: ungroupedExpanded
                        ? [...currentPreferences.collapsedGroupIds, UNGROUPED_PREFERENCE_ID]
                        : currentPreferences.collapsedGroupIds.filter(
                          (id) => id !== UNGROUPED_PREFERENCE_ID,
                        ),
                    })}
                    type="button"
                  >
                    <span className="conversation-group-title">未分组</span>
                  </button>
                  <span className="conversation-group-count">{ungroupedThreadIds.length}</span>
                </div>
                {ungroupedExpanded ? (
                  <div role="group">
                    {ungroupedThreadIds.map((threadId) => (
                      <ConversationThreadRow
                        active={activeThreadId === threadId}
                        allGroups={allGroups}
                        callbacks={callbacks}
                        key={threadId}
                        level={2}
                        onReorderThread={reorderThread(UNGROUPED_PREFERENCE_ID, ungroupedThreadIds)}
                        pinned={threadMetadata[threadId]?.pinned === true}
                        projectId={projectId}
                        thread={threads[threadId]}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
              <NavItemInfoCard
                anchorRect={ungroupedInfoCard.anchorRect}
                kind="group"
                open={ungroupedInfoCard.open}
                rows={[{ label: `${ungroupedThreadIds.length} 个对话` }]}
                title="未分组"
              />
            </div>
          );
        }
        const group = groupsById.get(groupId);
        if (!group) return null;
        const colorSlot = currentPreferences.colorSlotsByGroupId[group.task.id]
          ?? stableColorSlot(group.task.id);
        const expanded = !currentPreferences.collapsedGroupIds.includes(group.task.id);
        const groupThreadIds = orderedThreads(group.task.id, group.threadIds);
        return (
          <ConversationGroupRow
            activeThreadId={activeThreadId}
            allGroups={allGroups}
            callbacks={callbacks}
            colorSlot={colorSlot}
            expanded={expanded}
            key={group.task.id}
            onColorChange={(slot) => updatePreferences({
              ...currentPreferences,
              colorSlotsByGroupId: {
                ...currentPreferences.colorSlotsByGroupId,
                [group.task.id]: slot,
              },
            })}
            onReorderGroup={reorderGroup}
            onReorderThread={reorderThread(group.task.id, groupThreadIds)}
            onToggle={() => updatePreferences({
              ...currentPreferences,
              collapsedGroupIds: expanded
                ? [...currentPreferences.collapsedGroupIds, group.task.id]
                : currentPreferences.collapsedGroupIds.filter((id) => id !== group.task.id),
            })}
            projectId={projectId}
            task={group.task}
            threadIds={groupThreadIds}
            threadMetadata={threadMetadata}
            threads={threads}
          />
        );
      })}
      {preferenceWarning ? (
        <p className="group-preference-warning" role="status">
          分组设置仅在本次使用，无法保存本地设置。
        </p>
      ) : null}
    </div>
  );
}
