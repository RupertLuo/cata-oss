import { useRef, useState } from "react";
import { Search, Trash2, Upload } from "lucide-react";

import type { MeetingSummaryResource } from "../../../local-backend/meeting";
import { toAppFailure } from "../../../local-backend/app-failure";
import { CatalystAlertDialog } from "../../../ui/components/dialog/CatalystAlertDialog";
import { CatalystContextMenu } from "../../../ui/components/menu/CatalystContextMenu";
import { CwSpinner } from "../../../ui/components/feedback/Loading";
import { RenameDialog } from "../../workspace/RenameDialog";
import { meetingWorkflowLabel } from "../meeting-workflow";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";

export function MeetingList({
  loading,
  meetings,
  onImport,
  onMoveToTrash,
  onQueryChange,
  onRename,
  onSelect,
  query,
  selectedId,
}: {
  loading: boolean;
  meetings: MeetingSummaryResource[];
  onImport(): void;
  onMoveToTrash(meetingId: string): Promise<unknown>;
  onQueryChange(query: string): void;
  onRename(meetingId: string, title: string): Promise<unknown>;
  onSelect(meetingId: string): void;
  onTrash?(): void;
  query: string;
  selectedId: string | null;
}) {
  const [trashConfirmation, setTrashConfirmation] = useState<{
    meeting: MeetingSummaryResource;
    opener: HTMLButtonElement | null;
  } | null>(null);
  const closeTrashConfirmation = () => {
    const opener = trashConfirmation?.opener;
    setTrashConfirmation(null);
    window.setTimeout(() => opener?.focus(), 0);
  };

  return (
    <aside aria-label="会议列表" className="meeting-list-pane">
      <header>
        <div>
          <small>会议纪要</small>
          <h2>我的会议</h2>
        </div>
        <button aria-label="导入会议" onClick={onImport} type="button">
          <Upload aria-hidden="true" size={16} />
        </button>
      </header>
      <label className="meeting-search">
        <Search aria-hidden="true" size={15} />
        <input
          aria-label="搜索会议"
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          placeholder="搜索会议"
          type="search"
          value={query}
        />
      </label>
      <div className="meeting-list-scroll">
        {loading && meetings.length === 0 ? (
          <div className="meeting-list-empty"><CwSpinner size={17} />正在载入会议</div>
        ) : meetings.length === 0 ? (
          <div className="meeting-list-empty">
            <strong>还没有会议</strong>
            <span>导入资料，或从“现场会议”开始录制。</span>
          </div>
        ) : (
          <ul>
            {meetings.map((meeting) => (
              <MeetingListRow
                key={meeting.meetingId}
                meeting={meeting}
                onConfirmTrash={(target, opener) => {
                  setTrashConfirmation({ meeting: target, opener });
                }}
                onMoveToTrash={onMoveToTrash}
                onRename={onRename}
                onSelect={onSelect}
                selected={meeting.meetingId === selectedId}
              />
            ))}
          </ul>
        )}
      </div>
      {trashConfirmation ? (
        <MoveToTrashDialog
          meeting={trashConfirmation.meeting}
          onClose={closeTrashConfirmation}
          onConfirm={() => onMoveToTrash(trashConfirmation.meeting.meetingId)}
        />
      ) : null}
    </aside>
  );
}

function MeetingListRow({
  meeting,
  onConfirmTrash,
  onMoveToTrash,
  onRename,
  onSelect,
  selected,
}: {
  meeting: MeetingSummaryResource;
  onConfirmTrash(meeting: MeetingSummaryResource, opener: HTMLButtonElement | null): void;
  onMoveToTrash(meetingId: string): Promise<unknown>;
  onRename(meetingId: string, title: string): Promise<unknown>;
  onSelect(meetingId: string): void;
  selected: boolean;
}) {
  const [renameOpen, setRenameOpen] = useState(false);
  const rowButtonRef = useRef<HTMLButtonElement>(null);

  const canRename = meeting.workflow.allowedActions.includes("rename");
  const canTrash = meeting.workflow.allowedActions.includes("trash");
  return (
    <CatalystContextMenu.Root>
      <CatalystContextMenu.Trigger render={<li className="meeting-list-row" />}>
        <button
          aria-current={selected ? "page" : undefined}
          aria-label={`${meeting.title}，${kindLabel(meeting.kind)}`}
          className={selected ? "is-selected" : undefined}
          onClick={() => onSelect(meeting.meetingId)}
          ref={rowButtonRef}
          type="button"
        >
          <span className="meeting-list-row-heading">
            <strong>{meeting.title}</strong>
            <time dateTime={new Date(meeting.createdAtMs).toISOString()}>
              {meetingDate(meeting.createdAtMs)}
            </time>
          </span>
          <span className="meeting-list-row-meta">
            <span>{kindLabel(meeting.kind)}</span>
            <span>{meetingWorkflowLabel[meeting.workflow.primary]}</span>
          </span>
        </button>
      </CatalystContextMenu.Trigger>
      <CatalystContextMenu.Portal>
        <CatalystContextMenu.Positioner>
          <CatalystContextMenu.Popup
          aria-label={`${meeting.title} 会议操作`}
          className="group-menu bounded-menu meeting-list-menu"
          finalFocus={rowButtonRef}
        >
          <CatalystContextMenu.Item
            disabled={!canRename}
            nativeButton
            onClick={() => setRenameOpen(true)}
            render={<button type="button" />}
          >
            重命名
          </CatalystContextMenu.Item>
          <CatalystContextMenu.Item
            disabled={!canTrash}
            nativeButton
            onClick={() => {
              if (requiresTrashConfirmation(meeting)) {
                onConfirmTrash(meeting, rowButtonRef.current);
              } else {
                void onMoveToTrash(meeting.meetingId).catch(recordFailureHandler("meeting.trash.move"));
              }
            }}
            render={<button type="button" />}
          >
            归档
          </CatalystContextMenu.Item>
          {!canTrash ? <span className="meeting-list-menu-hint">请先停止当前工作</span> : null}
          </CatalystContextMenu.Popup>
        </CatalystContextMenu.Positioner>
      </CatalystContextMenu.Portal>
      {renameOpen ? (
        <RenameDialog
          failureContext="会议重命名失败"
          fieldLabel="会议名称"
          initialValue={meeting.title}
          onClose={() => {
            setRenameOpen(false);
            rowButtonRef.current?.focus();
          }}
          onConfirm={(title) => onRename(meeting.meetingId, title)}
          title={`重命名 ${meeting.title}`}
          toFailure={(error) => {
            recordFailure("meeting.rename", error);
            return toAppFailure(error, {
              status: null,
              code: "meeting_rename_failed",
              message: "会议重命名失败。",
              action: "请重试。",
              retryable: null,
              diagnostic: null,
            });
          }}
        />
      ) : null}
    </CatalystContextMenu.Root>
  );
}

function requiresTrashConfirmation(meeting: MeetingSummaryResource): boolean {
  return meeting.activeJob !== null
    && ["waitingForUser", "stopped", "interrupted"].includes(meeting.activeJob.state);
}

function MoveToTrashDialog({
  meeting,
  onClose,
  onConfirm,
}: {
  meeting: MeetingSummaryResource;
  onClose(): void;
  onConfirm(): Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } catch (error) {
      recordFailure("meeting.list.confirm", error);
    } finally {
      onClose();
    }
  };
  return (
    <CatalystAlertDialog.Root
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      open
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="dialog-backdrop">
          <CatalystAlertDialog.Popup className="thread-action-dialog" initialFocus={confirmRef}>
            <CatalystAlertDialog.Title className="catalyst-visually-hidden">
              归档
            </CatalystAlertDialog.Title>
            <h2>将“{meeting.title}”归档？</h2>
            <CatalystAlertDialog.Description>
              归档将放弃未完成的工作，会议资料仍可从已归档中恢复。
            </CatalystAlertDialog.Description>
            <div className="dialog-actions">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={onClose}
                type="button"
              >
                取消
              </button>
              <button
                className="primary-button"
                disabled={busy}
                onClick={() => void confirm()}
                ref={confirmRef}
                type="button"
              >
                {busy ? "正在归档…" : "确认归档"}
              </button>
            </div>
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}

function kindLabel(kind: MeetingSummaryResource["kind"]): string {
  return kind === "imported" ? "导入内容" : "现场录制";
}

function meetingDate(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp)).replace(/\s+/g, " ");
}
