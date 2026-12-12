import { FileAudio, Files, FileText } from "lucide-react";

import type { MeetingDetailResource } from "../../../local-backend/meeting";
import {
  isCaptureOrSaveStatus,
  meetingWorkflowLabel,
} from "../meeting-workflow";

export function MeetingSummary({
  meeting,
}: {
  meeting: MeetingDetailResource;
}) {
  const meetingSources = meeting.sources.filter(
    (source) => source.role === "segmentMaterial",
  );
  const importedRecordings = meetingSources.filter(
    (source) => source.mediaType === "audio",
  ).length;
  const importedTranscripts = meetingSources.filter(
    (source) => source.mediaType === "transcript",
  ).length;
  const recordingStatus = meeting.kind === "imported"
    ? `${importedRecordings} 份录音`
    : meeting.workflow.primary === "saveFailed"
      ? meeting.workflow.allowedActions.includes("retryLiveSave")
        ? "录音待保存"
        : "录音无法恢复"
      : isCaptureOrSaveStatus(meeting.workflow.primary)
        ? meetingWorkflowLabel[meeting.workflow.primary]
        : `${meeting.recordings.length} 份录音`;
  return (
    <section aria-label="会议基本信息" className="meeting-summary">
      <div className="meeting-summary-title">
        <span>{meeting.kind === "imported" ? "导入内容" : "现场录制"}</span>
        <h2>{meeting.title}</h2>
        <time dateTime={new Date(meeting.createdAtMs).toISOString()}>
          {new Intl.DateTimeFormat("zh-CN", {
            year: "numeric",
            month: "long",
            day: "numeric",
          }).format(new Date(meeting.createdAtMs))}
        </time>
      </div>
      <dl>
        <div>
          <dt><FileAudio aria-hidden="true" size={15} />录音</dt>
          <dd>{recordingStatus}</dd>
        </div>
        {meeting.kind === "imported" ? (
          <div>
            <dt><Files aria-hidden="true" size={15} />导入逐字稿</dt>
            <dd>{importedTranscripts} 份逐字稿</dd>
          </div>
        ) : null}
        <div>
          <dt><FileText aria-hidden="true" size={15} />高质量逐字稿</dt>
          <dd>{meeting.transcript ? "已有高质量逐字稿" : "尚未生成高质量逐字稿"}</dd>
        </div>
      </dl>
    </section>
  );
}
