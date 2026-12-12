import type {
  MeetingPrimaryStatus,
  MeetingWorkflowResource,
} from "../../local-backend/meeting";

export const meetingWorkflowLabel: Record<MeetingPrimaryStatus, string> = {
  recordingStarting: "正在开始",
  recording: "录音中",
  recordingPaused: "已暂停",
  recordingInterrupted: "录音可继续",
  saving: "正在保存",
  saveFailed: "保存失败",
  generatingTranscript: "逐字稿生成中",
  generatingMinutes: "会议纪要生成中",
  needsUser: "需要处理",
  generationStopped: "生成已停止",
  generationFailed: "生成失败",
  needsSourceConfirmation: "待确认资料",
  readyToGenerate: "待生成",
  generated: "已生成",
  trashed: "已删除",
};

export function isCaptureOrSaveStatus(status: MeetingPrimaryStatus): boolean {
  return status === "recordingStarting"
    || status === "recording"
    || status === "recordingPaused"
    || status === "recordingInterrupted"
    || status === "saving"
    || status === "saveFailed";
}

export function needsWorkflowNotice(workflow: MeetingWorkflowResource): boolean {
  return isCaptureOrSaveStatus(workflow.primary)
    || workflow.primary === "generationFailed";
}
