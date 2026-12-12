// Boundary: Workbench Renderer navigation; owns local interaction and delegates Thread mutations to commands.

import {
  MoreHorizontal,
  SquarePen,
} from "lucide-react";
import { useRef, useState, type DragEvent } from "react";

import type { AppFailure } from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";
import type {
  TaskResource,
  ThreadDisplayMetadata,
  ThreadResource,
} from "../../../local-backend/contracts";
import { CatalystMenu } from "../../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { ConversationGroupDialog } from "./ConversationGroupDialog";
import { ConversationThreadRow } from "./ConversationThreadRow";
import {
  moveThread,
  workspaceFailure,
  type ConversationGroupCallbacks,
} from "./conversation-row-support";
import { deleteConversationGroup } from "./group-actions";
import { draggedThreadId, THREAD_DRAG_TYPE } from "./group-dnd";
import { GROUP_COLOR_SLOT_COUNT } from "./group-preferences";
import { NavItemInfoCard } from "../NavItemInfoCard";
import { useDropActiveReset } from "../../common/useDropActiveReset";
import { useHoverInfoCard } from "../useHoverInfoCard";
import {
  NAVIGATION_DRAG_TYPE,
  readNavigationDrag,
  writeNavigationDrag,
} from "../navigation-dnd";

export { ConversationThreadRow } from "./ConversationThreadRow";
export type { ConversationGroupCallbacks } from "./conversation-row-support";

export function ConversationGroupRow({
  activeThreadId,
  allGroups,
  callbacks,
  colorSlot,
  expanded,
  onColorChange,
  onReorderGroup,
  onReorderThread,
  onToggle,
  projectId,
  task,
  threadIds,
  threadMetadata,
  threads,
}: {
  activeThreadId: string | null;
  allGroups: TaskResource[];
  callbacks: ConversationGroupCallbacks;
  colorSlot: number;
  expanded: boolean;
  onColorChange: (slot: number) => void;
  onReorderGroup?: (sourceGroupId: string, targetGroupId: string) => void;
  onReorderThread?: (sourceThreadId: string, targetThreadId: string) => boolean;
  onToggle: () => void;
  projectId: string;
  task: TaskResource;
  threadIds: string[];
  threadMetadata: Record<string, ThreadDisplayMetadata>;
  threads: Record<string, ThreadResource>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [renameOnMenuClose, setRenameOnMenuClose] = useState(false);
  const [draftTitle, setDraftTitle] = useState(task.title);
  const [renamePending, setRenamePending] = useState(false);
  const [renameFailure, setRenameFailure] = useState<AppFailure | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState<string>();
  const [deleteFailure, setDeleteFailure] = useState<AppFailure | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  useDropActiveReset(dropActive, setDropActive);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const renameInFlight = useRef(false);
  const infoCard = useHoverInfoCard();

  const closeDialog = () => {
    setDeleteOpen(false);
    setDeleteMessage(undefined);
    setDeleteFailure(null);
    actionButtonRef.current?.focus();
  };
  const commitRename = async () => {
    if (renameInFlight.current) return;
    const title = draftTitle.trim();
    if (!title || title === task.title) {
      setEditing(false);
      return;
    }
    renameInFlight.current = true;
    setRenamePending(true);
    setRenameFailure(null);
    try {
      await callbacks.onRenameGroup(task.id, title);
      setEditing(false);
    } catch (error) {
      recordFailure("workspace.group.rename", error);
      setRenameFailure(workspaceFailure(error, "group_rename_failed", "The group name could not be saved."));
    } finally {
      renameInFlight.current = false;
      setRenamePending(false);
    }
  };
  const drop = (event: DragEvent<HTMLDivElement>) => {
    const navigationDrag = readNavigationDrag(event);
    if (navigationDrag?.kind === "group" && onReorderGroup) {
      event.preventDefault();
      event.stopPropagation();
      setDropActive(false);
      onReorderGroup(navigationDrag.id, task.id);
      return;
    }
    const threadId = draggedThreadId(event);
    setDropActive(false);
    if (!threadId || callbacks.isThreadProtected(threadId)) return;
    event.preventDefault();
    event.stopPropagation();
    moveThread(callbacks, threadId, {
      type: "task",
      projectId,
      taskId: task.id,
    });
  };
  return (
    <div
      aria-expanded={expanded}
      aria-label={`${task.title} ${threadIds.length}`}
      aria-level={1}
      className="conversation-group-item"
      data-drop-active={dropActive || undefined}
      data-group-color-slot={colorSlot}
      // Dragging to select text inside the rename field would otherwise start a
      // group drag and blur the field away.
      draggable={!editing}
      onDragStart={(event) => {
        const draggedElement = event.target instanceof Element
          ? event.target.closest<HTMLElement>('[draggable="true"]')
          : null;
        if (draggedElement && draggedElement !== event.currentTarget) return;
        event.dataTransfer.effectAllowed = "move";
        writeNavigationDrag(event, { kind: "group", id: task.id });
      }}
      onDragLeave={() => setDropActive(false)}
      onDragOver={(event) => {
        if (
          !event.dataTransfer.types?.includes(THREAD_DRAG_TYPE)
          && !event.dataTransfer.types?.includes(NAVIGATION_DRAG_TYPE)
        ) return;
        event.preventDefault();
        setDropActive(true);
      }}
      onDrop={drop}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "ArrowLeft" && expanded) {
          event.preventDefault();
          onToggle();
        }
        if (event.key === "ArrowRight" && !expanded) {
          event.preventDefault();
          onToggle();
        }
      }}
      role="treeitem"
      tabIndex={0}
    >
      <div className="conversation-group-rail">
        <div className="conversation-group-row" {...infoCard.handlers}>
          {editing ? (
            <input
              aria-label={`编辑 ${task.title} 分组名称`}
              autoFocus
              className="group-rename-input"
              disabled={renamePending}
              onBlur={() => void commitRename()}
              onChange={(event) => setDraftTitle(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void commitRename();
                if (event.key === "Escape") {
                  setDraftTitle(task.title);
                  setEditing(false);
                }
              }}
              value={draftTitle}
            />
          ) : (
            <button
              aria-expanded={expanded}
              aria-label={`${expanded ? "折叠" : "展开"}分组 ${task.title}`}
              className="conversation-group-toggle"
              onClick={onToggle}
              type="button"
            >
              <span className="conversation-group-title">{task.title}</span>
            </button>
          )}
          <span className="conversation-group-count">{threadIds.length}</span>
          <div className="conversation-group-actions">
            <button
              aria-label={`在 ${task.title} 中新建对话`}
              className="group-action-button group-new-thread"
              onClick={() => callbacks.onNewThread?.(task.id)}
              type="button"
            >
              <SquarePen aria-hidden="true" size={13} />
            </button>
            <CatalystMenu.Root
              onOpenChange={(open) => {
                // Reopening abandons a rename that never got its close.
                if (open) setRenameOnMenuClose(false);
                setMenuOpen(open);
              }}
              // Renaming waits for the popup to finish closing: it is unmounted
              // only after its close animation, and mounting the field earlier
              // lets the unmount's focus handling blur it away.
              onOpenChangeComplete={(open) => {
                if (open || !renameOnMenuClose) return;
                setRenameOnMenuClose(false);
                setEditing(true);
              }}
              open={menuOpen}
            >
              <CatalystMenu.Trigger
                aria-label={`${task.title} 的分组操作`}
                className="group-action-button"
                ref={actionButtonRef}
              >
                <MoreHorizontal aria-hidden="true" size={14} />
              </CatalystMenu.Trigger>
              <CatalystMenu.Portal>
                <CatalystMenu.Positioner align="end" sideOffset={4}>
                  <CatalystMenu.Popup
                    aria-label={`${task.title} 分组操作`}
                    className="group-menu bounded-menu"
                    // Returning focus to the trigger would blur the rename
                    // field that this close is about to open.
                    finalFocus={renameOnMenuClose ? false : actionButtonRef}
                  >
                    <CatalystMenu.Item onClick={() => callbacks.onNewThread?.(task.id)}>
                      新建对话
                    </CatalystMenu.Item>
                    <CatalystMenu.Item onClick={() => {
                      setRenameFailure(null);
                      setRenameOnMenuClose(true);
                    }}>
                      重命名
                    </CatalystMenu.Item>
                    <CatalystMenu.SubmenuRoot>
                      <CatalystMenu.SubmenuTrigger>更改颜色</CatalystMenu.SubmenuTrigger>
                      <CatalystMenu.Portal>
                        <CatalystMenu.Positioner align="start" side="right" sideOffset={4}>
                          <CatalystMenu.Popup
                            aria-label={`${task.title} 分组颜色`}
                            className="group-menu group-color-menu"
                          >
                            <CatalystMenu.RadioGroup
                              className="group-color-options"
                              onValueChange={(slot: number) => onColorChange(slot)}
                              value={colorSlot}
                            >
                              {Array.from({ length: GROUP_COLOR_SLOT_COUNT }, (_, slot) => (
                                <CatalystMenu.RadioItem
                                  aria-label={`颜色 ${slot + 1}`}
                                  closeOnClick
                                  data-color-slot={slot}
                                  key={slot}
                                  value={slot}
                                >
                                  <span aria-hidden="true" />
                                </CatalystMenu.RadioItem>
                              ))}
                            </CatalystMenu.RadioGroup>
                          </CatalystMenu.Popup>
                        </CatalystMenu.Positioner>
                      </CatalystMenu.Portal>
                    </CatalystMenu.SubmenuRoot>
                    <CatalystMenu.Item onClick={() => setDeleteOpen(true)}>
                      删除分组
                    </CatalystMenu.Item>
                  </CatalystMenu.Popup>
                </CatalystMenu.Positioner>
              </CatalystMenu.Portal>
            </CatalystMenu.Root>
          </div>
        </div>
        {/* The failure panel is a block, not a row cell: a 30px three-column
            row cannot hold it without displacing the count and the actions. */}
        {renameFailure ? <ErrorNotice compact context="分组重命名失败" failure={renameFailure} /> : null}
        {expanded ? (
          <div role="group">
            {threadIds.map((threadId) => (
              <ConversationThreadRow
                active={activeThreadId === threadId}
                allGroups={allGroups}
                callbacks={callbacks}
                currentGroupId={task.id}
                key={threadId}
                level={2}
                onReorderThread={onReorderThread}
                pinned={threadMetadata[threadId]?.pinned === true}
                projectId={projectId}
                thread={threads[threadId]}
              />
            ))}
          </div>
        ) : null}
      </div>
      <NavItemInfoCard
        anchorRect={infoCard.anchorRect}
        kind="group"
        open={infoCard.open}
        rows={[{ label: `${threadIds.length} 个对话` }]}
        title={task.title}
      />
      {deleteOpen ? (
        <ConversationGroupDialog
          deleteMessage={deleteMessage}
          deleteFailure={deleteFailure}
          deletePending={deletePending}
          deleteThreadCount={threadIds.length}
          groupTitle={task.title}
          mode="delete"
          onCancel={closeDialog}
          onDelete={async () => {
            if (!callbacks.onMoveThread) {
              setDeleteMessage("当前无法移动对话，分组未删除。");
              return;
            }
            setDeletePending(true);
            setDeleteMessage(undefined);
            setDeleteFailure(null);
            try {
              const result = await deleteConversationGroup({
                archiveGroup: callbacks.onArchiveGroup,
                groupId: task.id,
                moveToProjectRoot: (threadId) => callbacks.onMoveThread?.(threadId, {
                  type: "projectRoot",
                  projectId,
                }),
                threadIds,
              });
              if (result.status === "deleted") {
                closeDialog();
              } else {
                setDeleteMessage(
                  `已移出 ${result.movedCount} 条，${result.failedCount} 条失败。请重试。`,
                );
                setDeleteFailure(result.failure);
              }
            } catch (error) {
              recordFailure("workspace.group.archive", error);
              setDeleteFailure(workspaceFailure(
                error,
                "group_archive_failed",
                "The conversations were moved, but the group could not be archived.",
              ));
            } finally {
              setDeletePending(false);
            }
          }}
        />
      ) : null}
    </div>
  );
}
