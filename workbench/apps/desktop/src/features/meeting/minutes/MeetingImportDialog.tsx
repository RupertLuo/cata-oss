import { FilePlus2, X } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import type { TurnAttachment } from "../../../local-backend/contracts";
import { recordFailure } from "../../../platform/error-diagnostics";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  MeetingDetailResource,
  MeetingImportRequest,
} from "../../../local-backend/meeting";
import { pickTurnAttachments } from "../../../platform/turn-attachment-picker";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { isSupportedMeetingSource } from "./meeting-source-files";

export function MeetingImportDialog({
  onCancel,
  onImport,
  onImported,
  onPick = pickTurnAttachments,
}: {
  onCancel(): void;
  onImport(request: MeetingImportRequest): Promise<MeetingDetailResource>;
  onImported(detail: MeetingDetailResource): void;
  onPick?: () => Promise<TurnAttachment[]>;
}) {
  const [title, setTitle] = useState("");
  const [files, setFiles] = useState<TurnAttachment[]>([]);
  const [ignoredCount, setIgnoredCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [pickPending, setPickPending] = useState(false);
  const pickInFlight = useRef(false);
  const pickGeneration = useRef(0);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const pick = async () => {
    if (pickInFlight.current) return;
    const generation = ++pickGeneration.current;
    pickInFlight.current = true;
    setPickPending(true);
    setFailure(null);
    try {
      const selected = await onPick();
      if (pickGeneration.current !== generation) return;
      const supported = selected.filter(isSupportedMeetingSource);
      setIgnoredCount(selected.length - supported.length);
      setFiles((current) => {
        const merged = [...current, ...supported];
        return merged.filter((file, index) => (
          merged.findIndex((candidate) => candidate.path === file.path) === index
        )).slice(0, 32);
      });
    } catch (error) {
      recordFailure("meeting.import.pick", error);
      if (pickGeneration.current === generation) setFailure(importFailure(
        error,
        "meeting_source_picker_failed",
        "未能打开文件选择器。",
        "请稍后重试。",
      ));
    } finally {
      if (pickGeneration.current === generation) {
        pickInFlight.current = false;
        setPickPending(false);
      }
    }
  };
  const submit = async () => {
    const nextTitle = title.trim();
    if (files.length === 0 || submitting || pickInFlight.current) return;
    setSubmitting(true);
    setFailure(null);
    try {
      const detail = await onImport({
        ...(nextTitle ? { title: nextTitle } : {}),
        sources: files.map((file) => ({
          originalName: file.name,
          path: file.path,
        })),
      });
      onImported(detail);
    } catch (error) {
      recordFailure("meeting.import.run", error);
      setFailure(importFailure(
        error,
        "meeting_import_failed",
        "会议导入失败。",
        "请确认文件仍然可用后重试。",
      ));
    } finally {
      setSubmitting(false);
    }
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !submitting) {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="dialog-backdrop">
      <div
        aria-label="导入会议"
        aria-modal="true"
        className="meeting-dialog meeting-import-dialog thread-action-dialog"
        onKeyDown={keyDown}
        role="dialog"
      >
        <header>
          <div>
            <small>录音或逐字稿</small>
            <h2>导入一场会议</h2>
          </div>
          <button
            aria-label="关闭导入会议"
            className="icon-button"
            disabled={submitting || pickPending}
            onClick={onCancel}
            type="button"
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        <label className="meeting-dialog-field">
          <span>会议名称（选填）</span>
          <input
            autoFocus
            maxLength={256}
            onChange={(event) => setTitle(event.currentTarget.value)}
            placeholder="留空则按导入时间命名"
            value={title}
          />
        </label>
        <button
          aria-label="选择录音或逐字稿"
          className="meeting-file-picker"
          disabled={submitting || pickPending}
          onClick={() => void pick()}
          type="button"
        >
          <FilePlus2 aria-hidden="true" size={19} />
          <span>
            <strong>选择录音或逐字稿</strong>
            <small>可同时选择多份，导入后按会议顺序整理</small>
          </span>
        </button>
        {files.length > 0 ? (
          <ul aria-label="待导入资料" className="meeting-import-files">
            {files.map((file) => (
              <li key={file.path}>
                <span title={file.path}>{file.name}</span>
                <button
                  aria-label={`移除 ${file.name}`}
                  disabled={submitting}
                  onClick={() => setFiles((current) => (
                    current.filter((candidate) => candidate.path !== file.path)
                  ))}
                  type="button"
                >
                  <X aria-hidden="true" size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {ignoredCount > 0 ? (
          <p className="meeting-dialog-note">已忽略 {ignoredCount} 个不支持的项目</p>
        ) : null}
        {failure ? <ErrorNotice compact context="会议导入失败" failure={failure} /> : null}
        <div className="dialog-actions">
          <button
            className="secondary-button"
            disabled={submitting || pickPending}
            onClick={onCancel}
            type="button"
          >
            取消
          </button>
          <button
            className="primary-button"
            disabled={files.length === 0 || submitting || pickPending}
            onClick={() => void submit()}
            type="button"
          >
            {submitting ? "正在导入…" : "导入会议"}
          </button>
        </div>
      </div>
    </div>
  );
}

function importFailure(
  error: unknown,
  code: string,
  message: string,
  action: string,
): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
}
