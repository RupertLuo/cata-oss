import { useState } from "react";

import type {
  MeetingAllowedAction,
  MeetingJobResource,
} from "../../../local-backend/meeting";
import type { AppFailure } from "../../../local-backend/app-failure";
import { CwSpinner } from "../../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

export function MeetingJobStatus({
  allowedActions,
  job,
  onAbandon,
  onContinue,
  onReply,
  onStop,
  continuing = false,
  mutating = false,
  operationFailure = null,
  stopping = false,
}: {
  allowedActions: MeetingAllowedAction[];
  job: MeetingJobResource;
  onAbandon(): Promise<unknown> | unknown;
  onContinue(): Promise<unknown> | unknown;
  onReply(response: string): Promise<unknown> | unknown;
  onStop(): Promise<unknown> | unknown;
  continuing?: boolean;
  mutating?: boolean;
  operationFailure?: AppFailure | null;
  stopping?: boolean;
}) {
  const [reply, setReply] = useState("");
  const [abandonOpen, setAbandonOpen] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const copy = statusCopy(job);
  const running = job.state === "running";
  const retained = job.state === "interrupted" || job.state === "stopped";
  const canStop = allowedActions.includes("stopJob");
  const canContinue = allowedActions.includes("continueJob");
  const canReply = allowedActions.includes("replyJob");
  const canAbandon = allowedActions.includes("abandonJob");
  const historicalFailure = job.failure
    ?? (job.errorCode === null ? null : meetingJobFailure(job));
  const acceptsContinuationInput =
    retained && canReply && job.turnIds.length > 0;
  return (
    <section
      aria-label="会议生成过程"
      className={`meeting-job-status-group is-${job.state}`}
    >
      <div
        aria-live="polite"
        className={`meeting-job-status is-${job.state}`}
        role="status"
      >
        <div className="meeting-job-status-mark" aria-hidden="true">
          {running ? <CwSpinner size={18} /> : statusMark(job.state)}
        </div>
        <div>
          <strong>{copy.title}</strong>
          {job.state === "failed" ? null : <span>{copy.description}</span>}
        </div>
        <div className="meeting-job-status-actions">
          {canStop ? (
            <button
              className="secondary-button compact"
              disabled={mutating}
              onClick={() => {
                void (async () => onStop())().catch(recordFailureHandler("meeting.stop"));
              }}
              type="button"
            >
              {stopping ? "正在停止…" : "停止"}
            </button>
          ) : null}
          {canContinue ? (
            <button
              className="secondary-button compact"
              disabled={continuing || mutating}
              onClick={() => {
                void (async () => onContinue())().catch(recordFailureHandler("meeting.continue"));
              }}
              type="button"
            >
              {continuing ? "正在继续…" : "继续"}
            </button>
          ) : null}
          {canAbandon ? (
            <button
              className="secondary-button compact"
              disabled={mutating}
              onClick={() => setAbandonOpen(true)}
              type="button"
            >
              放弃任务
            </button>
          ) : null}
        </div>
      </div>
      {operationFailure ? (
        <ErrorNotice compact context="会议任务操作失败" failure={operationFailure} />
      ) : null}
      {historicalFailure ? (
        <ErrorNotice compact context="会议生成失败" failure={historicalFailure} />
      ) : null}
      {acceptsContinuationInput ? (
        <div className="meeting-job-reply">
          <label htmlFor={`meeting-job-reply-${job.jobId}`}>
            补充继续要求
          </label>
          <textarea
            id={`meeting-job-reply-${job.jobId}`}
            onChange={(event) => setReply(event.target.value)}
            placeholder="可选：补充本次继续执行的要求"
            value={reply}
          />
          <div className="meeting-job-reply-actions">
            <button
              className="primary-button compact"
              disabled={continuing || mutating || !reply.trim()}
              onClick={() => {
                void (async () => onReply(reply.trim()))().catch(recordFailureHandler("meeting.reply"));
              }}
              type="button"
            >
              发送要求并继续
            </button>
          </div>
        </div>
      ) : null}
      {abandonOpen ? (
        <div className="dialog-backdrop">
          <div
            aria-label="放弃本次生成"
            aria-modal="true"
            className="thread-action-dialog"
            role="alertdialog"
          >
            <h2>放弃本次生成？</h2>
            <p>
              将删除本次任务的临时文件，此操作不可恢复。
              已经正式保存的会议文件不会删除。
            </p>
            <div className="dialog-actions">
              <button
                className="secondary-button"
                disabled={abandoning}
                onClick={() => setAbandonOpen(false)}
                type="button"
              >
                取消
              </button>
              <button
                autoFocus
                className="primary-button"
                disabled={abandoning}
                onClick={() => {
                  setAbandoning(true);
                  void Promise.resolve()
                    .then(() => onAbandon())
                    .catch(recordFailureHandler("meeting.abandon"))
                    .finally(() => {
                      setAbandoning(false);
                      setAbandonOpen(false);
                    });
                }}
                type="button"
              >
                {abandoning ? "正在放弃…" : "确认放弃"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function MeetingJobStartingStatus() {
  return (
    <section
      aria-label="会议生成过程"
      aria-live="polite"
      className="meeting-job-status is-running"
      role="status"
    >
      <div className="meeting-job-status-mark" aria-hidden="true">
        <CwSpinner size={18} />
      </div>
      <div>
        <strong>会议纪要生成中</strong>
        <span>正在提交修改要求并准备新版本。</span>
      </div>
    </section>
  );
}

function statusCopy(job: MeetingJobResource): {
  description: string;
  title: string;
} {
  if (job.state === "waitingForUser") {
    return {
      title: "需要你的处理",
      description: "生成过程中遇到需要确认的问题，请完成确认后继续。",
    };
  }
  if (job.state === "interrupted") {
    return {
      title: "生成已中断",
      description: "会议上下文已经保留，可以从当前阶段继续。",
    };
  }
  if (job.state === "stopped") {
    return {
      title: "生成已停止",
      description: "会议上下文已经保留，可以从当前阶段继续。",
    };
  }
  if (job.state === "failed") {
    return {
      title: "生成失败",
      description: meetingJobErrorMessage(job),
    };
  }
  if (job.state === "completed") {
    return {
      title: "会议纪要已生成",
      description: "所选版本已经保存到本次会议。",
    };
  }
  return job.stage === "highQualityTranscript"
    ? {
        title: "高质量逐字稿生成中",
        description: "正在整理并校验会议的完整逐字稿。",
      }
    : {
        title: "会议纪要生成中",
        description: "正在根据逐字稿和补充资料生成所选版本。",
      };
}

export function meetingJobErrorMessage(job: MeetingJobResource): string {
  if (job.kind === "aiEdit") {
    return "修改未完成，原纪要仍然保留，可以检查模型服务后重试。";
  }
  if (
    job.errorCode?.startsWith("meeting_funasr")
    || job.errorCode === "meeting_transcription_failed"
    || job.errorCode === "meeting_transcription_unavailable"
  ) {
    return "录音转写未完成，请检查会议转写组件后重试。";
  }
  if (job.errorCode === "meeting_transcript_invalid") {
    return "正式文件尚未替换，请补齐输出或修正来源后重试。";
  }
  return "生成未完成，请检查模型服务和技能状态后重试。";
}

function meetingJobFailure(job: MeetingJobResource): AppFailure {
  return {
    status: null,
    code: job.kind === "aiEdit" ? "meeting_ai_edit_failed" : job.errorCode || "meeting_generation_failed",
    message: meetingJobErrorMessage(job),
    action: "请检查对应运行能力后重试，原有会议文件不会被修改。",
    retryable: null,
    diagnostic: null,
  };
}

function statusMark(state: MeetingJobResource["state"]): string {
  switch (state) {
    case "waitingForUser": return "?";
    case "stopped": return "Ⅱ";
    case "interrupted": return "Ⅱ";
    case "failed": return "!";
    case "completed": return "✓";
    case "running": return "";
  }
}
