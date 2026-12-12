import type { MeetingTranscriptionResource } from "../../../local-backend/contracts";
import type { DesktopModelPreparationState } from "../../../platform/desktop-models";
import type { AppFailure } from "../../../local-backend/app-failure";
import type {
  MeetingAllowedAction,
  MeetingKind,
  MeetingLiveStartRequest,
  MeetingPrimaryStatus,
} from "../../../local-backend/meeting";
import {
  requestMicrophoneAccess as requestSystemMicrophoneAccess,
  type MicrophonePermissionResult,
} from "../../../platform/microphone-permission";
import { CatalystField } from "../../../ui/components/form/CatalystField";
import { CatalystInput } from "../../../ui/components/form/CatalystInput";
import { CatalystRadioGroup } from "../../../ui/components/form/CatalystRadioGroup";
import { MeetingTranscriptionProgress } from "../MeetingTranscriptionProgress";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { LiveMeetingControls } from "./LiveMeetingControls";
import { LiveTranscript } from "./LiveTranscript";
import { useLiveMeetingController } from "./useLiveMeetingController";

const FAILURE_MESSAGES: Record<string, string> = {
  meeting_screen_recording_permission_required:
    "线上会议需要 macOS「录屏与系统录音」权限才能采集系统声音。",
  meeting_funasr_spawn_failed: "FunASR 无法启动，请检查开发配置。",
  meeting_funasr_start_failed: "录音器启动失败，请检查 FunASR Runtime 或音频/录屏权限后重试。",
  meeting_funasr_start_timeout: "录音器启动超时，本地语音模型可能仍在加载，请重试。",
  meeting_funasr_process_failed: "录音器意外退出，会议录制已停止。",
  postprocess_error: "录音处理异常，会议录制已停止。",
  meeting_funasr_exit_failed: "转写进程异常退出，逐字稿未能写入。",
  meeting_transcription_unavailable: "语音模型正在后台准备，请稍后重试。",
};

export function LiveMeetingPage({
  allowedActions = [],
  blocksNewLive = false,
  meetingId,
  meetingSessionId = null,
  meetingKind,
  meetingTitle,
  modelPreparation = { state: "ready" },
  mutation,
  onCancelStart = () => undefined,
  onPause,
  onResume,
  onStart,
  onStop,
  requestMicrophoneAccess = requestSystemMicrophoneAccess,
  resource,
  workflowStatus = null,
}: {
  allowedActions?: MeetingAllowedAction[];
  blocksNewLive?: boolean;
  meetingId: string | null;
  meetingSessionId?: string | null;
  meetingKind?: MeetingKind | null;
  meetingTitle?: string | null;
  modelPreparation?: DesktopModelPreparationState;
  mutation: string | null;
  onCancelStart?(): Promise<unknown> | unknown;
  onPause(): Promise<unknown> | unknown;
  onResume(): Promise<unknown> | unknown;
  onStart(request: MeetingLiveStartRequest): Promise<unknown> | unknown;
  onStop(): Promise<unknown> | unknown;
  requestMicrophoneAccess?: () => Promise<MicrophonePermissionResult>;
  resource: MeetingTranscriptionResource;
  workflowStatus?: MeetingPrimaryStatus | null;
}) {
  const {
    title, setTitle, kind, setKind,
    localError, startPending, cancelPending, stopPending, stopError, controlError,
    start, cancelStart, stop, runControl,
  } = useLiveMeetingController({
    meetingId,
    modelPreparation,
    onCancelStart,
    onStart,
    onStop,
    requestMicrophoneAccess,
    resource,
  });
  const ownsLowLevelResource = meetingSessionId !== null
    && resource.sessionId === meetingSessionId;
  const liveSource = resource.source === "offlineLive"
    || resource.source === "onlineLive";
  const detachedLiveResource = meetingId === null
    && mutation === "meeting-live-start"
    && liveSource
    && (
      resource.state === "starting"
      || resource.state === "recording"
      || resource.state === "paused"
    );
  const silentCompleted = resource.state === "completed"
    && resource.recordingAvailable
    && resource.segments.length === 0;
  const interrupted = workflowStatus === "recordingInterrupted";
  const recorderFailed = ownsLowLevelResource && resource.state === "failed";
  const captureFailed = recorderFailed && (
    workflowStatus === "recordingStarting"
    || workflowStatus === "recording"
    || workflowStatus === "recordingPaused"
  );
  const finalizing = blocksNewLive
    && (workflowStatus === "saving" || workflowStatus === "saveFailed");
  const modelPreparing = modelPreparation.state === "downloading"
    || localError?.code === "meeting_transcription_unavailable";
  const setup = (workflowStatus === null || finalizing) && !detachedLiveResource;
  if (setup) {
    return (
      <section className="live-meeting-page is-setup" aria-label="现场会议">
        <div className="live-meeting-setup">
          <div>
            <small>Cata Live</small>
            <h2>{finalizing ? "正在保存当前会议" : "开始一场现场会议"}</h2>
            <p>
              {finalizing
                ? "当前会议还在保存，保存完成后才能开始下一场。"
                : silentCompleted
                ? "会议已保存；本次录音未识别到有效语音。"
                : resource.state === "completed"
                ? "会议已保存，可在“会议纪要”中生成高质量逐字稿和纪要。"
                : "录音与实时逐字稿只在本机处理，停止后自动归入本次会议。"}
            </p>
          </div>
          {meetingId !== null && ownsLowLevelResource && resource.state === "failed" ? (
            <ErrorNotice
              compact
              context="录音器运行失败"
              failure={resource.failure ?? liveResourceFailure(resource.errorCode)}
            />
          ) : null}
          {stopError ? <ErrorNotice compact context="会议保存失败" failure={stopError} /> : null}
          <CatalystField.Root render={<label />}>
            <span>会议标题（可选）</span>
            <CatalystInput
              maxLength={256}
              onValueChange={setTitle}
              placeholder="例如：周度产品例会"
              value={title}
            />
          </CatalystField.Root>
          <fieldset>
            <legend>录制方式</legend>
            <CatalystRadioGroup.Root
              name="meeting-kind"
              onValueChange={(value) => setKind(value)}
              value={kind}
            >
              <label>
                <CatalystRadioGroup.Radio aria-label="线下会议" value="offlineLive">
                  <CatalystRadioGroup.Indicator />
                </CatalystRadioGroup.Radio>
                <span aria-hidden="true"><strong>线下会议</strong><small>录制麦克风声音</small></span>
              </label>
              <label>
                <CatalystRadioGroup.Radio aria-label="线上会议" value="onlineLive">
                  <CatalystRadioGroup.Indicator />
                </CatalystRadioGroup.Radio>
                <span aria-hidden="true"><strong>线上会议</strong><small>录制麦克风和系统音频</small></span>
              </label>
            </CatalystRadioGroup.Root>
          </fieldset>
          {modelPreparing ? <ModelPreparationProgress state={modelPreparation} /> : null}
          {localError && localError.code !== "meeting_transcription_unavailable" ? (
            <ErrorNotice compact context="会议录制未能开始" failure={localError} />
          ) : null}
          <button
            className="live-meeting-start"
            disabled={
              startPending
              || mutation === "meeting-live-start"
              || blocksNewLive
              || modelPreparation.state === "downloading"
            }
            onClick={() => void start()}
            type="button"
          >
            {modelPreparation.state === "downloading"
              ? "语音模型准备中"
              : startPending || mutation === "meeting-live-start"
                ? "正在开始…"
                : "开始录制"}
          </button>
        </div>
      </section>
    );
  }

  const persistentState = stopPending || workflowStatus === "saving"
    ? "stopping"
    : captureFailed
      ? "interrupted"
    : ownsLowLevelResource
      && (resource.state === "stopping" || resource.state === "transcribing")
      ? resource.state
      : workflowStatus === "recordingStarting"
        ? "starting"
        : workflowStatus === "recording"
          ? "recording"
          : workflowStatus === "recordingPaused"
            ? "paused"
            : interrupted
              ? "interrupted"
              : null;
  return (
    <section className="live-meeting-page" aria-label="现场会议">
      <header className="live-meeting-heading">
        <div>
          <small>
            {resource.source === "onlineLive" || meetingKind === "onlineLive"
              ? "线上会议"
              : "线下会议"}
          </small>
          <h2>{meetingTitle || title || "未命名会议"}</h2>
        </div>
      </header>
      <div className="live-meeting-workspace">
        {recorderFailed ? (
          <ErrorNotice
            compact
            context="录音器运行失败"
            failure={resource.failure ?? liveResourceFailure(resource.errorCode)}
          />
        ) : null}
        {stopError ? <ErrorNotice compact context="会议保存失败" failure={stopError} /> : null}
        {controlError ? (
          <ErrorNotice compact context="会议录制操作失败" failure={controlError} />
        ) : null}
        <LiveMeetingControls
          allowedActions={captureFailed
            ? allowedActions.filter((action) => action !== "resumeLive")
            : allowedActions}
          cancelPending={cancelPending}
          mutation={stopPending ? "meeting-live-stop" : mutation}
          onCancelStart={cancelStart}
          onPause={() => runControl(onPause, {
            code: "meeting_live_pause_failed",
            message: "暂停录音失败。",
          })}
          onResume={() => runControl(onResume, {
            code: "meeting_live_resume_failed",
            message: "继续录音失败。",
          })}
          onStop={stop}
          persistentState={persistentState}
          resource={resource}
        />
        {resource.state === "transcribing" ? (
          <MeetingTranscriptionProgress
            progress={resource.progress}
            title="逐字稿生成进度"
          />
        ) : (
          <LiveTranscript
            segments={resource.segments}
            sessionKey={resource.sessionId ?? meetingId ?? "meeting-live"}
          />
        )}
      </div>
    </section>
  );
}

function ModelPreparationProgress({
  state,
}: {
  state: DesktopModelPreparationState;
}) {
  const percent = state.state === "downloading"
    && state.totalBytes !== null
    && state.totalBytes > 0
    ? Math.floor((state.completedBytes / state.totalBytes) * 100)
    : null;
  return (
    <section
      className="live-meeting-progress"
      aria-label="语音模型准备进度"
      role="status"
    >
      <div className="live-meeting-progress-heading">
        <strong>语音模型正在后台准备</strong>
        {percent === null ? <span>后台进行中</span> : <span>{percent}%</span>}
      </div>
      {percent === null ? null : (
        <div
          aria-label="语音模型下载进度"
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={percent}
          className="live-meeting-progress-track"
          role="progressbar"
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="live-meeting-progress-detail">
        <span>下载与校验在后台继续，完成后即可开始录制。</span>
      </div>
    </section>
  );
}

function liveResourceFailure(errorCode: string | null): AppFailure {
  const code = errorCode || "meeting_live_runtime_failed";
  return {
    status: null,
    code,
    message: FAILURE_MESSAGES[code] ?? "录音器未能启动。",
    action: "请检查运行环境后重试。",
    retryable: null,
    diagnostic: null,
  };
}
