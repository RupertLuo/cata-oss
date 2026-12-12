import { useCardConversationDrop } from "../../card-conversation/CardConversationContext";
import {
  Archive,
  MoreHorizontal,
  Pin,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";

import type {
  TaskResource,
  ThreadResource,
} from "../../../local-backend/contracts";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";
import { CatalystMenu } from "../../../ui/components/menu/CatalystMenu";
import { CatalystAlertDialog } from "../../../ui/components/dialog/CatalystAlertDialog";
import { MagneticDots } from "../../common/MagneticDots";
import { useActionConfirmationPreference } from "../../settings/action-confirmation-preference";
import {
  ThreadActionDialog,
  type ConfirmableThreadAction,
} from "../ThreadActionDialog";
import { parseConversationOrigin } from "../conversation-navigation";
import { NavItemInfoCard } from "../NavItemInfoCard";
import { RenameDialog } from "../RenameDialog";
import { useRelativeTimeClock } from "../RelativeTimeClock";
import {
  formatThreadRelativeTime,
  latestThreadActivityAt,
} from "../../common/thread-relative-time";
import { useHoverInfoCard } from "../useHoverInfoCard";
import {
  moveThread,
  workspaceFailure,
  type ConversationGroupCallbacks,
} from "./conversation-row-support";
import { draggedThreadId, THREAD_DRAG_TYPE } from "./group-dnd";
import "./ConversationThreadRow.css";

// Cata resumes every persisted Thread with a paginated history page, and the Runtime refuses
// `thread/rollback` for paginated Threads, so this action can only fail. Its successor,
// `thread/revert`, is absent from the pinned Runtime. Reopen this once the Runtime carries it.
const THREAD_ROLLBACK_AVAILABLE = false;

export function ConversationThreadRow({
  active,
  allGroups,
  archived = false,
  callbacks,
  currentGroupId,
  level,
  pinned = false,
  projectId,
  onReorderThread,
  thread,
}: {
  active: boolean;
  allGroups: TaskResource[];
  archived?: boolean;
  callbacks: ConversationGroupCallbacks;
  currentGroupId?: string;
  level: number;
  pinned?: boolean;
  projectId?: string;
  onReorderThread?: (sourceThreadId: string, targetThreadId: string) => boolean;
  thread?: ThreadResource;
}) {
  const cardDrop = useCardConversationDrop(thread?.id ?? null, archived || !thread || (thread ? callbacks.isThreadProtected(thread.id) : false));
  const [menuOpen, setMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [dialog, setDialog] = useState<ConfirmableThreadAction | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [reorderActive, setReorderActive] = useState(false);
  const {
    enabled: actionConfirmationEnabled,
    setEnabled: setActionConfirmationEnabled,
  } = useActionConfirmationPreference();
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const infoCard = useHoverInfoCard();
  const nowMs = useRelativeTimeClock();
  if (!thread) return null;
  const label = thread.name?.trim() || thread.preview || "新对话";
  const activityAt = latestThreadActivityAt(thread);
  const relativeTime = activityAt === null ? null : (
    <time
      className="thread-relative-time"
      dateTime={new Date(activityAt).toISOString()}
      title={new Date(activityAt).toLocaleString("zh-CN")}
    >
      {formatThreadRelativeTime(activityAt, nowMs)}
    </time>
  );
  const origin = parseConversationOrigin(thread.threadSource);
  const preview = thread.preview?.trim();
  const sessionInfoRows = preview && preview !== label
    ? [{ label: preview, muted: true }]
    : [];
  const canRollback = thread.turns.some((turn) => turn.state === "completed");
  // The rail carries every Thread's turns, so a session that is still working
  // announces itself here whether or not it is the one on screen.
  const running = thread.turns.some((turn) => turn.state === "inProgress");
  const protectedThread = callbacks.isThreadProtected(thread.id);
  const closeDialog = () => {
    setDialog(null);
    actionButtonRef.current?.focus();
  };
  const trackAction = (operation: () => unknown) => {
    if (actionPending) return;
    let result: unknown;
    try {
      result = operation();
    } catch (error) {
      recordFailure("workspace.thread.action", error);
      return;
    }
    if (!result || typeof (result as PromiseLike<unknown>).then !== "function") return;
    setActionPending(true);
    void Promise.resolve(result)
      .catch(recordFailureHandler("workspace.thread.action"))
      .finally(() => setActionPending(false));
  };
  const executeAction = (action: ConfirmableThreadAction) => {
    trackAction(() => {
      if (action === "archive") return callbacks.onArchiveThread?.(thread.id);
      if (action === "rollback") return callbacks.onRollbackLastTurn?.(thread.id);
      return callbacks.onSetThreadPinned?.(thread.id, action === "pin");
    });
  };
  const executeFork = () => {
    trackAction(() => callbacks.onForkThread?.(thread.id));
  };
  const requestAction = (action: ConfirmableThreadAction) => {
    infoCard.dismiss();
    setMenuOpen(false);
    if (actionConfirmationEnabled) {
      setDialog(action);
      return;
    }
      executeAction(action);
  };
  return (
    <div
      aria-label={label}
      aria-level={level}
      className={`thread-row group-thread-row ${active ? "active" : ""}`}
      data-conversation-origin={origin.type}
      data-thread-id={thread.id}
      data-card-drop-active={cardDrop["data-card-drop-active"]}
      data-reorder-active={reorderActive || undefined}
      draggable={!archived && !protectedThread}
      onContextMenu={(event) => {
        if (event.target instanceof Element && event.target.closest("input, [role='menu']")) return;
        event.preventDefault();
        if (protectedThread) return;
        infoCard.dismiss();
        setMenuOpen(true);
      }}
      onDragStart={(event) => {
        if (archived || protectedThread) {
          event.preventDefault();
          return;
        }
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(THREAD_DRAG_TYPE, thread.id);
      }}
      onDragLeave={(event) => { setReorderActive(false); cardDrop.onDragLeave(event); }}
      onDragOver={(event) => {
        cardDrop.onDragOver(event);
        if (event.defaultPrevented) return;
        if (!onReorderThread || !event.dataTransfer.types?.includes(THREAD_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setReorderActive(true);
      }}
      onDrop={(event) => {
        cardDrop.onDrop(event);
        setReorderActive(false);
        if (event.defaultPrevented) return;
        if (!onReorderThread) return;
        const sourceThreadId = draggedThreadId(event);
        if (!sourceThreadId || !onReorderThread(sourceThreadId, thread.id)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      role="treeitem"
      {...infoCard.handlers}
    >
      {archived ? (
        <span className="thread-row-label">
          <span className="thread-row-title">{label}</span>
          {relativeTime}
        </span>
      ) : (
        <button aria-label={label} onClick={() => callbacks.onSelectThread(thread.id)} type="button">
          <span className="thread-row-title">{label}</span>
          {relativeTime}
          {/* Live work outranks "已完成，尚未查看": a Thread that finished an earlier
              turn and is running the next one reads as working, not as waiting. */}
          {running ? (
            <MagneticDots className="thread-activity-dots" label="正在进行" />
          ) : callbacks.isThreadUnread?.(thread.id) ? (
            <span aria-label="已完成，尚未查看" className="thread-unread-dot" title="已完成，尚未查看" />
          ) : null}
        </button>
      )}
      <div className="thread-row-actions">
        {!archived ? (
          <>
            <button
              aria-label={pinned ? "取消置顶" : "置顶对话"}
              aria-pressed={pinned}
              className={`thread-quick-action${pinned ? " is-active" : ""}`}
               disabled={protectedThread || actionPending || !callbacks.onSetThreadPinned}
               onClick={() => requestAction(pinned ? "unpin" : "pin")}
              title={pinned ? "取消置顶" : "置顶"}
              type="button"
            >
              <Pin aria-hidden="true" fill={pinned ? "currentColor" : "none"} size={13} />
            </button>
            <button
              aria-label="归档对话"
              className="thread-quick-action"
               disabled={protectedThread || actionPending || !callbacks.onArchiveThread}
              onClick={() => requestAction("archive")}
              title="归档"
              type="button"
            >
              <Archive aria-hidden="true" size={13} />
            </button>
          </>
        ) : null}
        {archived ? (
          <>
            <button
              className="archived-thread-action"
              onClick={() => void callbacks.onUnarchiveThread?.(thread.id)}
              type="button"
            >
              <RotateCcw aria-hidden="true" size={14} />
              恢复
            </button>
            <button
              className="archived-thread-action is-danger"
              onClick={() => {
                infoCard.dismiss();
                setDeleteOpen(true);
              }}
              ref={actionButtonRef}
              type="button"
            >
              <Trash2 aria-hidden="true" size={14} />
              永久删除
            </button>
          </>
        ) : <CatalystMenu.Root onOpenChange={(open) => {
          if (open) infoCard.dismiss();
          setMenuOpen(open);
        }} open={menuOpen}>
           <CatalystMenu.Trigger
             aria-label="对话操作"
             className="thread-move"
             disabled={protectedThread || actionPending}
             ref={actionButtonRef}
          >
            <MoreHorizontal aria-hidden="true" size={13} />
          </CatalystMenu.Trigger>
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner align="end" sideOffset={4}>
              <CatalystMenu.Popup
                aria-label={`${label} 对话操作`}
                className="group-menu thread-move-menu bounded-menu"
              >
                <>
                    <CatalystMenu.Item onClick={() => {
                      setRenameOpen(true);
                    }}>
                      重命名
                    </CatalystMenu.Item>
                    <CatalystMenu.Item onClick={() => requestAction(pinned ? "unpin" : "pin")}>
                      {pinned ? "取消置顶" : "置顶"}
                    </CatalystMenu.Item>
                    <CatalystMenu.Item disabled={actionPending} onClick={() => void executeFork()}>
                      创建副本
                    </CatalystMenu.Item>
                    {THREAD_ROLLBACK_AVAILABLE ? (
                      <CatalystMenu.Item
                        disabled={!canRollback}
                        onClick={() => requestAction("rollback")}
                      >
                        回滚上一轮
                      </CatalystMenu.Item>
                    ) : null}
                    <CatalystMenu.Item onClick={() => requestAction("archive")}>
                      归档
                    </CatalystMenu.Item>
                    {projectId ? (
                      <CatalystMenu.Item
                        disabled={currentGroupId === undefined}
                        onClick={() => moveThread(callbacks, thread.id, {
                          type: "projectRoot",
                          projectId,
                        })}
                      >
                        移动到 未分组
                      </CatalystMenu.Item>
                    ) : null}
                    {allGroups.map((group) => (
                      <CatalystMenu.Item
                        disabled={currentGroupId === group.id}
                        key={group.id}
                        onClick={() => moveThread(callbacks, thread.id, {
                          type: "task",
                          projectId: group.projectId,
                          taskId: group.id,
                        })}
                      >
                        移动到 {group.title}
                      </CatalystMenu.Item>
                    ))}
                </>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>}
      </div>
      {renameOpen && callbacks.onRenameThread ? (
        <RenameDialog
          failureContext="对话重命名失败"
          fieldLabel="对话名称"
          initialValue={label}
          onClose={() => {
            setRenameOpen(false);
            actionButtonRef.current?.focus();
          }}
          onConfirm={(name) => callbacks.onRenameThread?.(thread.id, name)}
          title={`重命名 ${label}`}
          toFailure={(error) => {
            recordFailure("workspace.thread.rename", error);
            return workspaceFailure(
              error,
              "thread_rename_failed",
              "The conversation name could not be saved.",
            );
          }}
        />
      ) : null}
      {dialog ? (
        <ThreadActionDialog
          action={dialog}
          label={label}
          onCancel={closeDialog}
          onConfirm={(skipFutureConfirmations) => {
            const action = dialog;
            closeDialog();
            if (skipFutureConfirmations) setActionConfirmationEnabled(false);
            if (action === "archive") {
              // Let Base UI commit its close lifecycle and remove inert siblings before the
              // archive mutation can unmount this row.
              window.setTimeout(() => {
                executeAction(action);
              }, 0);
            } else {
              executeAction(action);
            }
          }}
        />
      ) : null}
      {deleteOpen ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open) {
              setDeleteOpen(false);
              actionButtonRef.current?.focus();
            }
          }}
          open
        >
          <CatalystAlertDialog.Portal>
            <CatalystAlertDialog.Viewport className="dialog-backdrop">
              <CatalystAlertDialog.Popup className="thread-action-dialog" initialFocus={deleteCancelRef}>
                <CatalystAlertDialog.Title>永久删除“{label}”？</CatalystAlertDialog.Title>
                <CatalystAlertDialog.Description>
                  该任务将从 Cata 中永久删除，且无法恢复。
                </CatalystAlertDialog.Description>
                <p className="dialog-warning">只有再次确认后才会执行。</p>
                <div className="dialog-actions">
                  <button
                    className="secondary-button"
                    disabled={deletePending}
                     onClick={() => {
                      setDeleteOpen(false);
                      actionButtonRef.current?.focus();
                    }}
                    ref={deleteCancelRef}
                    type="button"
                  >
                    取消
                  </button>
                  <button
                    className="primary-button"
                    disabled={deletePending}
                    onClick={() => {
                      setDeleteOpen(false);
                       setDeletePending(true);
                       window.setTimeout(() => {
                         void (async () => callbacks.onDeleteThread(thread.id))()
                           .catch(recordFailureHandler("workspace.thread.delete"))
                           .finally(() => setDeletePending(false));
                       }, 0);
                    }}
                    type="button"
                  >
                     {deletePending ? "删除中…" : "确认永久删除"}
                  </button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}
      <NavItemInfoCard
        anchorRect={infoCard.anchorRect}
        kind="session"
        open={!archived && !menuOpen && !renameOpen && dialog === null && infoCard.open}
        rows={sessionInfoRows}
        title={label}
      />
    </div>
  );
}
