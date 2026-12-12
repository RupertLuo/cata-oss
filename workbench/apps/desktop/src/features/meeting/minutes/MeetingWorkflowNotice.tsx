import type {
  MeetingPrimaryStatus,
  MeetingWorkflowResource,
} from "../../../local-backend/meeting";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

const noticeCopy: Partial<Record<
  MeetingPrimaryStatus,
  { title: string; description: string }
>> = {
  recordingStarting: {
    title: "正在开始录音",
    description: "录音启动完成后会在这里同步显示状态。",
  },
  recording: {
    title: "会议正在录制",
    description: "会议正在录制，结束后才能处理资料和生成纪要。",
  },
  recordingPaused: {
    title: "会议录音已暂停",
    description: "请在“现场会议”中继续或结束本次会议。",
  },
  recordingInterrupted: {
    title: "录音可继续",
    description: "已保存的录音仍可继续追加，也可以结束并保存本次会议。",
  },
  saving: {
    title: "正在保存",
    description: "正在保存本次会议，完成后会自动更新会议文件。",
  },
  generationFailed: {
    title: "生成失败",
    description: "未能完成本次生成，原有会议文件没有被修改。",
  },
};

export function MeetingWorkflowNotice({
  onGoToLive,
  onRetrySave,
  retrying,
  workflow,
}: {
  onGoToLive(): void;
  onRetrySave(): Promise<unknown> | unknown;
  retrying: boolean;
  workflow: MeetingWorkflowResource;
}) {
  const canRetry = workflow.allowedActions.includes("retryLiveSave");
  const copy = workflow.primary === "saveFailed"
      ? canRetry
        ? {
            title: "保存失败",
            description: "录音已保存，但未能加入本次会议。",
          }
        : {
            title: "录音无法恢复",
            description: "没有可恢复的完整录音，可以将本次会议归档。",
          }
    : noticeCopy[workflow.primary];
  if (!copy) return null;
  const canGoToLive = workflow.allowedActions.some((action) => (
    action === "pauseLive"
    || action === "resumeLive"
    || action === "stopLive"
  ));

  return (
    <div className="meeting-workflow-notice" role="status">
      <span>
        <strong>{copy.title}</strong>
        <small>{copy.description}</small>
      </span>
      {canRetry ? (
        <button
          className="secondary-button compact"
          disabled={retrying}
          onClick={() => {
            void (async () => onRetrySave())().catch(recordFailureHandler("meeting.save.retry"));
          }}
          type="button"
        >
          {retrying ? "正在重试…" : "重试保存"}
        </button>
      ) : null}
      {canGoToLive ? (
        <button
          className="secondary-button compact"
          onClick={onGoToLive}
          type="button"
        >
          前往现场会议
        </button>
      ) : null}
    </div>
  );
}
