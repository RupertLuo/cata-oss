import { ArrowLeft, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  MeetingDetailResource,
  MeetingSummaryResource,
} from "../../../local-backend/meeting";
import type { AppFailure } from "../../../local-backend/app-failure";
import type { MeetingOperationError } from "../../../state/meeting/state";
import { CwSpinner } from "../../../ui/components/feedback/Loading";
import { CatalystAlertDialog } from "../../../ui/components/dialog/CatalystAlertDialog";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

export function MeetingTrash({
  loading,
  meetings,
  mutation,
  operationError,
  onBack,
  onDelete,
  onRestore,
  onSelect,
  selected,
  selectedId,
  readFailure,
}: {
  loading: boolean;
  meetings: MeetingSummaryResource[];
  mutation: string | null;
  operationError: MeetingOperationError | null;
  onBack(): void;
  onDelete(meetingId: string): Promise<unknown>;
  onRestore(meetingId: string): Promise<unknown>;
  onSelect(meetingId: string): unknown;
  readFailure: AppFailure | null;
  selected: MeetingDetailResource | null;
  selectedId?: string | null;
}) {
  const [deleteTarget, setDeleteTarget] = useState<MeetingSummaryResource | null>(null);
  const effectiveSelectedId = selectedId === undefined ? selected?.meetingId : selectedId;
  const trashOperationError = operationError
    && (operationError.name === "meeting-restore" || operationError.name === "meeting-delete")
    ? operationError
    : null;
  const canRestore = selected?.workflow.allowedActions.includes("restore") ?? false;
  const canDelete = selected?.workflow.allowedActions.includes("delete") ?? false;
  useEffect(() => {
    if (!effectiveSelectedId && meetings[0]) {
      void (async () => onSelect(meetings[0].meetingId))().catch(recordFailureHandler("meeting.trash.select-initial"));
    }
  }, [effectiveSelectedId, meetings, onSelect]);

  return (
    <div className="meeting-trash">
      <aside>
        <header>
          <button aria-label="返回会议列表" onClick={onBack} type="button">
            <ArrowLeft aria-hidden="true" size={16} />
          </button>
          <div>
            <small>会议纪要</small>
             <h2>已归档</h2>
          </div>
        </header>
        <div className="meeting-trash-list">
          {readFailure ? (
            <ErrorNotice compact context="读取已归档会议失败" failure={readFailure} />
          ) : loading && meetings.length === 0 ? (
            <div className="meeting-list-empty"><CwSpinner size={17} />正在载入</div>
           ) : meetings.length === 0 ? (
            <div className="meeting-list-empty">还没有已归档会议纪要</div>
          ) : (
            <ul>
              {meetings.map((meeting) => (
                <li key={meeting.meetingId}>
                  <button
                    aria-current={meeting.meetingId === selected?.meetingId ? "page" : undefined}
                    className={meeting.meetingId === selected?.meetingId ? "is-selected" : undefined}
                    onClick={() => {
                      void (async () => onSelect(meeting.meetingId))().catch(recordFailureHandler("meeting.trash.select"));
                    }}
                    type="button"
                  >
                    <strong>{meeting.title}</strong>
                    <time>{formatDate(meeting.updatedAtMs)}</time>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
      <main>
        {trashOperationError ? (
            <ErrorNotice compact context="归档操作失败" failure={trashOperationError.failure} />
        ) : null}
        {selected ? (
          <section aria-label="已删除会议">
            <small>已归档会议纪要</small>
            <h2>{selected.title}</h2>
            <p>恢复后，会议资料、逐字稿和全部纪要版本都会回到会议列表。</p>
            <div>
              <button
                className="primary-button"
                disabled={mutation !== null || !canRestore}
                onClick={() => {
                  void (async () => onRestore(selected.meetingId))().catch(recordFailureHandler("meeting.trash.restore"));
                }}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={15} />
                恢复会议
              </button>
              <button
                className="secondary-button meeting-danger-button"
                disabled={mutation !== null || !canDelete}
                onClick={() => {
                  const target = meetings.find((meeting) => (
                    meeting.meetingId === selected.meetingId
                  ));
                  if (target) setDeleteTarget(target);
                }}
                type="button"
              >
                <Trash2 aria-hidden="true" size={15} />
                永久删除
              </button>
            </div>
          </section>
        ) : (
          <div className="meeting-detail-empty">选择一场已删除的会议</div>
        )}
      </main>
      {deleteTarget ? (
        <PermanentDeleteDialog
          busy={mutation === "meeting-delete"}
          meeting={deleteTarget}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async () => {
            await onDelete(deleteTarget.meetingId);
            setDeleteTarget(null);
          }}
        />
      ) : null}
    </div>
  );
}

function PermanentDeleteDialog({
  busy,
  meeting,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  meeting: MeetingSummaryResource;
  onCancel(): void;
  onConfirm(): Promise<void>;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  return (
    <CatalystAlertDialog.Root
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      open
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="dialog-backdrop">
          <CatalystAlertDialog.Popup className="thread-action-dialog" initialFocus={confirmRef}>
            <CatalystAlertDialog.Title className="catalyst-visually-hidden">
              永久删除会议
            </CatalystAlertDialog.Title>
            <h2>永久删除“{meeting.title}”？</h2>
            <CatalystAlertDialog.Description>
              这会删除会议资料、逐字稿和全部会议纪要版本，且无法恢复。
            </CatalystAlertDialog.Description>
            <p className="dialog-warning">只有再次确认后才会执行。</p>
            <div className="dialog-actions">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={onCancel}
                type="button"
              >
                取消
              </button>
              <button
                className="primary-button meeting-delete-confirm"
                disabled={busy}
                onClick={() => {
                  void onConfirm().catch(recordFailureHandler("meeting.trash.delete-confirm"));
                }}
                ref={confirmRef}
                type="button"
              >
                {busy ? "正在删除…" : "确认永久删除"}
              </button>
            </div>
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).format(new Date(timestamp));
}
