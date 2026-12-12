import { CirclePause, CirclePlay, Square } from "lucide-react";

import type { MeetingTranscriptionResource } from "../../../local-backend/contracts";
import type { MeetingAllowedAction } from "../../../local-backend/meeting";

type PersistentLiveState = MeetingTranscriptionResource["state"] | "interrupted";

export function LiveMeetingControls({
  allowedActions,
  cancelPending,
  mutation,
  onCancelStart,
  onPause,
  onResume,
  onStop,
  persistentState,
  resource,
}: {
  allowedActions: MeetingAllowedAction[];
  cancelPending: boolean;
  mutation: string | null;
  onCancelStart(): Promise<unknown> | unknown;
  onPause(): Promise<unknown> | unknown;
  onResume(): Promise<unknown> | unknown;
  onStop(): Promise<unknown> | unknown;
  persistentState?: PersistentLiveState | null;
  resource: MeetingTranscriptionResource;
}) {
  const state = persistentState ?? resource.state;
  const busy = mutation !== null
    && !(mutation === "meeting-live-start" && state !== "starting");
  return (
    <section className="live-meeting-controls" aria-label="会议控制">
      <div aria-label="会议录制状态" className="live-meeting-status" role="status">
        <span className={state === "recording" ? "is-recording" : undefined}>
          {stateLabel(state)}
        </span>
        <time>{formatElapsed(state === "starting" ? 0 : resource.elapsedMs)}</time>
        <span>{resource.segments.length} 个片段</span>
      </div>
      <p className="live-meeting-save-note">
        {state === "interrupted"
          ? allowedActions.includes("resumeLive")
            ? "已保存的录音仍在本机，可继续追加或结束并保存。"
            : "录制已停止，可结束并保存已经录下的内容。"
          : state === "stopping" || state === "transcribing"
            ? "录音已停止，正在本机保存会议。"
          : state === "recording" || state === "paused"
            ? "录音会持续保存到本机；停止后自动归入本次会议。"
            : "正在启动录音设备，成功后才会开始计时和保存录音。"}
      </p>
      <div className="live-meeting-actions">
        {state === "starting" ? (
          <button
            disabled={cancelPending}
            onClick={() => void onCancelStart()}
            type="button"
          >
            <Square aria-hidden="true" size={14} />
            {cancelPending ? "正在取消…" : "取消启动"}
          </button>
        ) : null}
        {state === "recording" ? (
          <>
            <button
              disabled={busy || !allowedActions.includes("pauseLive")}
              onClick={() => void onPause()}
              type="button"
            >
              <CirclePause aria-hidden="true" size={16} /> 暂停录制
            </button>
            <button
              className="is-primary"
              disabled={busy || !allowedActions.includes("stopLive")}
              onClick={() => void onStop()}
              type="button"
            >
              <Square aria-hidden="true" size={14} /> 停止并保存
            </button>
          </>
        ) : null}
        {state === "paused" ? (
          <>
            <button
              disabled={busy || !allowedActions.includes("resumeLive")}
              onClick={() => void onResume()}
              type="button"
            >
              <CirclePlay aria-hidden="true" size={16} /> 继续录制
            </button>
            <button
              className="is-primary"
              disabled={busy || !allowedActions.includes("stopLive")}
              onClick={() => void onStop()}
              type="button"
            >
              <Square aria-hidden="true" size={14} /> 停止并保存
            </button>
          </>
        ) : null}
        {state === "interrupted" ? (
          <>
            {allowedActions.includes("resumeLive") ? (
              <button disabled={busy} onClick={() => void onResume()} type="button">
                <CirclePlay aria-hidden="true" size={16} /> 继续录制
              </button>
            ) : null}
            <button
              className="is-primary"
              disabled={busy || !allowedActions.includes("stopLive")}
              onClick={() => void onStop()}
              type="button"
            >
              <Square aria-hidden="true" size={14} /> 结束并保存
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}

export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function stateLabel(
  state: MeetingTranscriptionResource["state"] | PersistentLiveState,
): string {
  switch (state) {
    case "starting": return "正在启动录音设备";
    case "recording": return "会议正在录制";
    case "paused": return "录音已暂停";
    case "interrupted": return "录音意外中断";
    case "stopping": return "正在保存会议";
    case "transcribing": return "正在保存会议";
    case "completed": return "会议已保存";
    case "failed": return "会议处理失败";
    case "aborted": return "本次录制已取消";
    case "idle": return "尚未开始";
  }
}
