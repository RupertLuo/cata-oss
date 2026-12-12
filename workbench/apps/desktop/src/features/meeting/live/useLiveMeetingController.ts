// Boundary: local live-meeting interaction state; backend workflow and session authority stay upstream.

import { useEffect, useRef, useState } from "react";

import type { MeetingTranscriptionResource } from "../../../local-backend/contracts";
import type { MeetingLiveStartRequest } from "../../../local-backend/meeting";
import {
  toAppFailure,
  type AppFailure,
} from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";
import type { DesktopModelPreparationState } from "../../../platform/desktop-models";
import type { MicrophonePermissionResult } from "../../../platform/microphone-permission";

interface LiveMeetingControllerOptions {
  meetingId: string | null;
  modelPreparation: DesktopModelPreparationState;
  onCancelStart(): Promise<unknown> | unknown;
  onStart(request: MeetingLiveStartRequest): Promise<unknown> | unknown;
  onStop(): Promise<unknown> | unknown;
  requestMicrophoneAccess(): Promise<MicrophonePermissionResult>;
  resource: MeetingTranscriptionResource;
}

export function useLiveMeetingController({
  meetingId,
  modelPreparation,
  onCancelStart,
  onStart,
  onStop,
  requestMicrophoneAccess,
  resource,
}: LiveMeetingControllerOptions) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"offlineLive" | "onlineLive">("offlineLive");
  const [localError, setLocalError] = useState<AppFailure | null>(null);
  const [startPending, setStartPending] = useState(false);
  const startPendingRef = useRef(false);
  const startCommandPendingRef = useRef(false);
  const startPendingOwner = useRef<object | null>(null);
  const operationGeneration = useRef(0);
  const [cancelPending, setCancelPending] = useState(false);
  const cancelPendingOwner = useRef<object | null>(null);
  const [stopPending, setStopPending] = useState(false);
  const stopPendingOwner = useRef<object | null>(null);
  const [stopError, setStopError] = useState<AppFailure | null>(null);
  const [controlError, setControlError] = useState<AppFailure | null>(null);
  useEffect(() => {
    if (meetingId === null && resource.state === "completed") {
      setTitle("");
    }
  }, [meetingId, resource.sessionId, resource.state]);

  useEffect(() => {
    ++operationGeneration.current;
    startPendingOwner.current = null;
    cancelPendingOwner.current = null;
    stopPendingOwner.current = null;
    startPendingRef.current = false;
    setStartPending(false);
    setCancelPending(false);
    setStopPending(false);
    setLocalError(null);
    setStopError(null);
    setControlError(null);
  }, [meetingId]);

  useEffect(() => {
    if (startCommandPendingRef.current) return;
    ++operationGeneration.current;
    startPendingOwner.current = null;
    startPendingRef.current = false;
    setStartPending(false);
    setStopError(null);
    setControlError(null);
  }, [resource.sessionId]);

  useEffect(() => {
    if (modelPreparation.state !== "ready") return;
    setLocalError((failure) =>
      failure?.code === "meeting_transcription_unavailable" ? null : failure,
    );
  }, [modelPreparation.state]);

  const start = async () => {
    if (startPendingRef.current) return;
    const generation = ++operationGeneration.current;
    const pendingOwner = {};
    startPendingOwner.current = pendingOwner;
    startPendingRef.current = true;
    setStartPending(true);
    setLocalError(null);
    setStopError(null);
    setStopPending(false);
    setControlError(null);
    let permission: MicrophonePermissionResult | null = null;
    try {
      permission = await requestMicrophoneAccess();
    } catch (error) {
      recordFailure("meeting.live.permission", error);
      if (operationGeneration.current === generation)
        setLocalError(
          liveFailure(
            error,
            "microphone_permission_request_failed",
            "The microphone permission status could not be checked.",
            "Open system microphone settings and retry.",
          ),
        );
    }
    if (permission) {
      if (permission.status !== "granted") {
        if (operationGeneration.current === generation)
          setLocalError({
            status: null,
            code: "microphone_permission_required",
            message: "需要麦克风权限才能开始录制。",
            action: "请在系统设置中允许 Cata 使用麦克风后重试。",
            retryable: null,
            diagnostic: null,
          });
      } else {
        try {
          if (operationGeneration.current === generation) {
            startCommandPendingRef.current = true;
            try {
              await onStart({
                kind,
                ...(title.trim() ? { title: title.trim() } : {}),
              });
            } finally {
              startCommandPendingRef.current = false;
            }
          }
        } catch (error) {
          const failure = liveFailure(
            error,
            "meeting_live_start_failed",
            "无法开始录音。",
            "请检查会议运行环境后重试。",
          );
          if (failure.code !== "meeting_transcription_unavailable") {
            recordFailure("meeting.live.start", error);
          }
          if (operationGeneration.current === generation)
            setLocalError(failure);
        }
      }
    }
    if (startPendingOwner.current === pendingOwner) {
      startPendingOwner.current = null;
      startPendingRef.current = false;
      setStartPending(false);
    }
  };
  const cancelStart = async () => {
    if (cancelPending) return;
    const generation = ++operationGeneration.current;
    const pendingOwner = {};
    cancelPendingOwner.current = pendingOwner;
    startPendingOwner.current = null;
    startPendingRef.current = false;
    setStartPending(false);
    setCancelPending(true);
    setControlError(null);
    try {
      await onCancelStart();
    } catch (error) {
      recordFailure("meeting.live.cancel", error);
      if (operationGeneration.current === generation)
        setControlError(
          liveFailure(
            error,
            "meeting_live_cancel_failed",
            "取消启动失败。",
            "请重试取消录音启动。",
          ),
        );
    } finally {
      if (cancelPendingOwner.current === pendingOwner) {
        cancelPendingOwner.current = null;
        setCancelPending(false);
      }
    }
  };
  const stop = async () => {
    const generation = ++operationGeneration.current;
    const pendingOwner = {};
    stopPendingOwner.current = pendingOwner;
    setStopPending(true);
    setStopError(null);
    setControlError(null);
    try {
      await onStop();
    } catch (error) {
      recordFailure("meeting.live.stop", error);
      if (operationGeneration.current === generation)
        setStopError(
          liveFailure(
            error,
            "meeting_live_stop_failed",
            "会议保存失败，请到“会议纪要”查看并处理。",
            null,
          ),
        );
    } finally {
      if (stopPendingOwner.current === pendingOwner) {
        stopPendingOwner.current = null;
        setStopPending(false);
      }
    }
  };
  const runControl = async (
    action: () => Promise<unknown> | unknown,
    fallback: { code: string; message: string },
  ) => {
    const generation = ++operationGeneration.current;
    setControlError(null);
    try {
      await action();
    } catch (error) {
      recordFailure("meeting.live.control", error);
      if (operationGeneration.current === generation)
        setControlError(
          liveFailure(
            error,
            fallback.code,
            fallback.message,
            "请重试该录音操作。",
          ),
        );
    }
  };
  return {
    title,
    setTitle,
    kind,
    setKind,
    localError,
    startPending,
    cancelPending,
    stopPending,
    stopError,
    controlError,
    start,
    cancelStart,
    stop,
    runControl,
  };
}

function liveFailure(
  error: unknown,
  code: string,
  message: string,
  action: string | null,
): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
  if (failure.code === "meeting_screen_recording_permission_required") {
    return {
      ...failure,
      message: "线上会议需要 macOS「录屏与系统录音」权限才能采集系统声音。",
      action:
        "请在「系统设置 → 隐私与安全性 → 录屏与系统录音」中允许 Cata（开发模式为 Electron）并重启应用，或切换为「线下会议」（仅录制麦克风）。",
    };
  }
  if (failure.code === "meeting_funasr_start_timeout") {
    return {
      ...failure,
      message: "录音器启动超时，本地语音模型可能仍在加载。",
      action: "请稍后重试；若正在进行另一场导入音频转写，请等待其完成。",
    };
  }
  if (failure.code === "meeting_funasr_start_failed") {
    return {
      ...failure,
      message: "录音器启动失败，请检查音频设备或系统录屏/麦克风权限。",
      action: "若选择了「线上会议」，请先在 macOS 系统中开启「录屏与系统录音」权限，或切换为「线下会议」。",
    };
  }
  return failure;
}
