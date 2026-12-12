// Boundary: Workbench Renderer archive center; delegates lifecycle mutations to feature bindings.

import { ChevronDown, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import { toAppFailure } from "../../local-backend/app-failure";
import type { MeetingSummaryResource } from "../../local-backend/meeting";
import { recordFailure, recordFailureHandler } from "../../platform/error-diagnostics";
import type { ThreadDisplayMetadata, ThreadResource } from "../../local-backend/contracts";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { ConversationThreadRow, type ConversationGroupCallbacks } from "./groups/ConversationGroupRow";

interface ArchivedMeetingBinding {
  state: {
    archivedList: MeetingSummaryResource[];
    archivedLoading: boolean;
    archivedReadFailure: AppFailure | null;
  };
  actions: {
    loadArchived?(): Promise<void>;
    permanentlyDelete(meetingId: string): Promise<unknown>;
    restore(meetingId: string): Promise<unknown>;
  };
}

export function ArchivedThreadsPage({
  failure,
  meeting,
  onDeleteThread,
  onUnarchiveThread,
  threadMetadata,
  threadOrder,
  threads,
}: {
  failure?: AppFailure | null;
  meeting?: ArchivedMeetingBinding;
  onDeleteThread: (threadId: string) => void;
  onUnarchiveThread?: (threadId: string) => Promise<unknown> | unknown;
  threadMetadata: Record<string, ThreadDisplayMetadata>;
  threadOrder: string[];
  threads: Record<string, ThreadResource>;
}) {
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({ tasks: true });
  const [meetingMutation, setMeetingMutation] = useState<string | null>(null);
  const [meetingFailure, setMeetingFailure] = useState<AppFailure | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MeetingSummaryResource | null>(null);
  const [archiveLoadSettled, setArchiveLoadSettled] = useState(false);

  useEffect(() => {
    setArchiveLoadSettled(false);
    void meeting?.actions.loadArchived?.()
      .catch(recordFailureHandler("meeting.archived.load"))
      .finally(() => setArchiveLoadSettled(true));
  }, [meeting?.actions]);

  const callbacks: ConversationGroupCallbacks = {
    isThreadProtected: () => false,
    onArchiveGroup: () => undefined,
    onDeleteThread,
    onRenameGroup: () => undefined,
    onSelectThread: () => undefined,
    onUnarchiveThread,
  };
  const archivedMeetings = meeting?.state.archivedList ?? [];
  const runMeetingMutation = async (
    meetingId: string,
    mutation: "restore" | "delete",
  ): Promise<boolean> => {
    if (!meeting || meetingMutation) return false;
    setMeetingMutation(`${mutation}:${meetingId}`);
    setMeetingFailure(null);
    try {
      if (mutation === "restore") await meeting.actions.restore(meetingId);
      else await meeting.actions.permanentlyDelete(meetingId);
      await meeting.actions.loadArchived?.();
      return true;
    } catch (error) {
      recordFailure(
        mutation === "restore" ? "meeting.archived.restore" : "meeting.archived.delete",
        error,
      );
      setMeetingFailure(toAppFailure(error, {
        status: null,
        code: `archived_meeting_${mutation}_failed`,
        message: mutation === "restore" ? "会议恢复失败。" : "会议永久删除失败。",
        action: "请重试。",
        retryable: null,
        diagnostic: null,
      }));
      return false;
    } finally {
      setMeetingMutation(null);
    }
  };
  const sections: ArchiveSectionDefinition[] = [
    {
      id: "tasks",
      label: "任务",
      count: threadOrder.length,
      content: (
        <div aria-label="已归档任务列表" className="archived-threads-list" role="tree">
          {threadOrder.map((threadId) => (
            <ConversationThreadRow
              active={false}
              allGroups={[]}
              archived
              callbacks={callbacks}
              key={threadId}
              level={1}
              pinned={threadMetadata[threadId]?.pinned === true}
              thread={threads[threadId]}
            />
          ))}
          {threadOrder.length === 0 ? <p className="archived-threads-empty">还没有已归档任务。</p> : null}
        </div>
      ),
    },
    {
      id: "meetings",
      label: "会议纪要",
      count: archiveLoadSettled ? archivedMeetings.length : "…",
      content: meeting?.state.archivedReadFailure ? (
        <ErrorNotice compact context="已归档会议加载失败" failure={meeting.state.archivedReadFailure} />
      ) : meeting?.state.archivedLoading && archivedMeetings.length === 0 ? (
        <p className="archived-threads-empty">正在载入会议纪要…</p>
      ) : archivedMeetings.length === 0 ? (
        <p className="archived-threads-empty">还没有已归档会议纪要。</p>
      ) : (
        <div aria-label="已归档会议纪要列表" className="archived-meetings-list">
          {archivedMeetings.map((archivedMeeting) => (
            <ArchivedMeetingRow
              busy={meetingMutation !== null}
              key={archivedMeeting.meetingId}
              meeting={archivedMeeting}
              onDelete={() => setDeleteTarget(archivedMeeting)}
              onRestore={() => void runMeetingMutation(archivedMeeting.meetingId, "restore")}
            />
          ))}
        </div>
      ),
    },
  ];

  return (
    <section aria-label="归档中心" className="archived-threads-page">
      <header>
        <div>
          <h1>已归档</h1>
          <p>集中查看、恢复或永久删除已归档的任务和会议纪要。</p>
        </div>
      </header>
      {failure ? <ErrorNotice compact context="已归档任务加载失败" failure={failure} /> : null}
      {meetingFailure ? <ErrorNotice compact context="已归档会议操作失败" failure={meetingFailure} /> : null}
      {sections.map((section) => (
        <ArchiveSection
          count={section.count}
          expanded={expandedSections[section.id] === true}
          key={section.id}
          label={section.label}
          onToggle={() => setExpandedSections((current) => ({
            ...current,
            [section.id]: current[section.id] !== true,
          }))}
        >
          {section.content}
        </ArchiveSection>
      ))}
      {deleteTarget ? (
        <PermanentDeleteDialog
          busy={meetingMutation === `delete:${deleteTarget.meetingId}`}
          meeting={deleteTarget}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async () => {
            if (await runMeetingMutation(deleteTarget.meetingId, "delete")) {
              setDeleteTarget(null);
            }
          }}
        />
      ) : null}
    </section>
  );
}

interface ArchiveSectionDefinition {
  id: string;
  label: string;
  count: ReactNode;
  content: ReactNode;
}

function ArchiveSection({
  children,
  count,
  expanded,
  label,
  onToggle,
}: {
  children: ReactNode;
  count: ReactNode;
  expanded: boolean;
  label: string;
  onToggle(): void;
}) {
  return (
    <section className="archived-section">
      <button
        aria-expanded={expanded}
        className="archived-section-toggle"
        onClick={onToggle}
        type="button"
      >
        <ChevronDown aria-hidden="true" size={16} />
        <strong>{label}</strong>
        <span>{count}</span>
      </button>
      {expanded ? <div className="archived-section-content">{children}</div> : null}
    </section>
  );
}

function ArchivedMeetingRow({
  busy,
  meeting,
  onDelete,
  onRestore,
}: {
  busy: boolean;
  meeting: MeetingSummaryResource;
  onDelete(): void;
  onRestore(): void;
}) {
  const canRestore = meeting.workflow.allowedActions.includes("restore");
  const canDelete = meeting.workflow.allowedActions.includes("delete");
  return (
    <div className="archived-meeting-row">
      <div className="archived-meeting-info">
        <strong>{meeting.title}</strong>
        <time dateTime={new Date(meeting.updatedAtMs).toISOString()}>
          {formatDate(meeting.updatedAtMs)}
        </time>
      </div>
      <div className="archived-row-actions">
        <button disabled={busy || !canRestore} onClick={onRestore} type="button">
          <RotateCcw aria-hidden="true" size={14} />
          恢复
        </button>
        <button className="is-danger" disabled={busy || !canDelete} onClick={onDelete} type="button">
          <Trash2 aria-hidden="true" size={14} />
          永久删除
        </button>
      </div>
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
    <CatalystAlertDialog.Root onOpenChange={(open) => { if (!open && !busy) onCancel(); }} open>
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="dialog-backdrop">
          <CatalystAlertDialog.Popup className="thread-action-dialog" initialFocus={confirmRef}>
            <CatalystAlertDialog.Title className="catalyst-visually-hidden">
              永久删除会议纪要
            </CatalystAlertDialog.Title>
            <h2>永久删除“{meeting.title}”？</h2>
            <CatalystAlertDialog.Description>
              这会删除会议资料、逐字稿和全部会议纪要版本，且无法恢复。
            </CatalystAlertDialog.Description>
            <div className="dialog-actions">
              <button className="secondary-button" disabled={busy} onClick={onCancel} type="button">取消</button>
              <button
                className="primary-button meeting-delete-confirm"
                disabled={busy}
                onClick={() => void onConfirm()}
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
