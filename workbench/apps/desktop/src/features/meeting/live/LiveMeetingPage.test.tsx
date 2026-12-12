import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MeetingTranscriptionResource } from "../../../local-backend/contracts";
import type { MeetingAllowedAction } from "../../../local-backend/meeting";
import { LocalApiError } from "../../../local-backend/local-api-error";
import { LiveMeetingPage } from "./LiveMeetingPage";

afterEach(cleanup);

describe("LiveMeetingPage", () => {
  it("owns the whole start flow before microphone permission resolves", async () => {
    let resolvePermission!: (value: { status: "granted" }) => void;
    const requestMicrophoneAccess = vi.fn(() => new Promise<{ status: "granted" }>((resolve) => {
      resolvePermission = resolve;
    }));
    const onStart = vi.fn(async () => undefined);
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={requestMicrophoneAccess}
        resource={resource()}
      />,
    );

    const start = screen.getByRole("button", { name: "开始录制" });
    fireEvent.click(start);
    fireEvent.click(start);

    expect(requestMicrophoneAccess).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "正在开始…" })).toBeDisabled();
    resolvePermission({ status: "granted" });
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
  });

  it("does not start a retired session after microphone permission resolves", async () => {
    let resolvePermission!: (value: { status: "granted" }) => void;
    const requestMicrophoneAccess = vi.fn(() => new Promise<{ status: "granted" }>((resolve) => {
      resolvePermission = resolve;
    }));
    const onStart = vi.fn(async () => undefined);
    const first = resource({ sessionId: "session-a" });
    const { rerender } = render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={requestMicrophoneAccess}
        resource={first}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));
    rerender(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={requestMicrophoneAccess}
        resource={resource({ sessionId: "session-b" })}
      />,
    );
    await act(async () => {
      resolvePermission({ status: "granted" });
      await Promise.resolve();
    });

    expect(onStart).not.toHaveBeenCalled();
  });

  it("keeps the start failure visible while its low-level session settles", async () => {
    let rejectStart!: (error: unknown) => void;
    const onStart = vi.fn(() => new Promise<void>((_, reject) => {
      rejectStart = reject;
    }));
    const props = {
      meetingId: null,
      onPause: vi.fn(),
      onResume: vi.fn(),
      onStart,
      onStop: vi.fn(),
      requestMicrophoneAccess: vi.fn(async () => ({ status: "granted" as const })),
    };
    const view = render(
      <LiveMeetingPage {...props} mutation={null} resource={resource()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());

    view.rerender(
      <LiveMeetingPage
        {...props}
        mutation="meeting-live-start"
        resource={resource({
          sessionId: "session-starting",
          source: "offlineLive",
          state: "starting",
        })}
      />,
    );
    await act(async () => rejectStart(new LocalApiError(503, {
      code: "meeting_funasr_spawn_failed",
      message: "FunASR failed to start.",
      action: "Repair the transcription runtime and retry.",
    })));
    view.rerender(
      <LiveMeetingPage
        {...props}
        mutation={null}
        resource={resource({
          errorCode: "meeting_funasr_spawn_failed",
          sessionId: "session-starting",
          source: "offlineLive",
          state: "failed",
        })}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("会议转写组件无法启动。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("FunASR failed to start.");
    expect(screen.getByRole("button", { name: "开始录制" })).toBeVisible();
  });

  it("starts an optional-title offline or online meeting through the formal Meeting action", async () => {
    const onStart = vi.fn(async () => undefined);
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={vi.fn(async () => ({ status: "granted" as const }))}
        resource={resource()}
      />,
    );

    const title = screen.getByLabelText("会议标题（可选）");
    expect(title).toHaveAttribute("data-catalyst-input");
    fireEvent.change(title, {
      target: { value: "周度产品例会" },
    });
    const online = screen.getByRole("radio", { name: "线上会议" });
    expect(online).toHaveAttribute("data-catalyst-radio");
    fireEvent.click(online);
    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));

    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith({
        kind: "onlineLive",
        title: "周度产品例会",
      }),
    );
  });

  it("shows background model preparation as progress instead of an error", () => {
    render(
      <LiveMeetingPage
        meetingId={null}
        modelPreparation={{
          state: "downloading",
          completedBytes: 125,
          totalBytes: 500,
        }}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource()}
      />,
    );

    expect(screen.getByRole("status", { name: "语音模型准备进度" })).toHaveTextContent("25%");
    expect(screen.getByRole("progressbar", { name: "语音模型下载进度" })).toHaveAttribute(
      "aria-valuenow",
      "25",
    );
    expect(screen.getByRole("button", { name: "语音模型准备中" })).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("presents a model-readiness response as status instead of a start error", async () => {
    const onStart = vi.fn(async () => {
      throw new LocalApiError(503, {
        code: "meeting_transcription_unavailable",
        message: "Meeting transcription is unavailable.",
        action: "Voice models are being prepared in the background. Try again shortly.",
      });
    });
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={async () => ({ status: "granted" })}
        resource={resource()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));

    expect(await screen.findByRole("status", { name: "语音模型准备进度" })).toHaveTextContent(
      "语音模型正在后台准备",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps setup retryable and explains a failed start request", async () => {
    const onStart = vi.fn(async () => {
      throw diagnosticError("meeting_live_start_failed", "FunASR handshake refused");
    });
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={async () => ({ status: "granted" })}
        resource={resource()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveAttribute("data-error-code", "meeting_live_start_failed"));
    expect(screen.getByRole("alert")).toHaveTextContent("无法开始录音。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Meeting live start was rejected.");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(
      "原始说明：FunASR handshake refused",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
  });

  it.each([
    ["starting", "正在启动录音设备"],
    ["recording", "会议正在录制"],
    ["paused", "录音已暂停"],
  ] as const)("renders the truthful %s state", (state, status) => {
    render(
      <LiveMeetingPage
        allowedActions={state === "recording"
          ? ["pauseLive", "stopLive"]
          : state === "paused"
            ? ["resumeLive", "stopLive"]
            : []}
        meetingId={"a".repeat(32)}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          elapsedMs: 65_000,
          segments: [{ startMs: 0, endMs: 1_000, speaker: "SPK0", text: "第一项" }],
          source: "offlineLive",
          state,
        })}
        workflowStatus={state === "starting"
          ? "recordingStarting"
          : state === "recording"
            ? "recording"
            : "recordingPaused"}
      />,
    );

    expect(screen.getByRole("status", { name: "会议录制状态" })).toHaveTextContent(status);
    expect(screen.getByText(state === "starting" ? "00:00:00" : "00:01:05")).toBeVisible();
    expect(screen.getByText("1 个片段")).toBeVisible();
    if (state === "recording") {
      expect(screen.getByRole("button", { name: "暂停录制" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
    }
    if (state === "paused") {
      expect(screen.getByRole("button", { name: "继续录制" })).toBeEnabled();
    }
    if (state === "starting") {
      expect(screen.getByRole("button", { name: "取消启动" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "暂停录制" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "停止并保存" })).not.toBeInTheDocument();
      expect(screen.getByText("正在启动录音设备，成功后才会开始计时和保存录音。")).toBeVisible();
    }
  });

  it("keeps recording controls enabled while an accepted start mutation retires", () => {
    render(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        mutation="meeting-live-start"
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-recording",
          source: "offlineLive",
          state: "recording",
        })}
        workflowStatus="recording"
      />,
    );

    expect(screen.getByRole("button", { name: "暂停录制" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
  });

  it("cancels a live session that is still starting", async () => {
    const onCancelStart = vi.fn(async () => undefined);
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation="meeting-live-start"
        onCancelStart={onCancelStart}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-starting",
          source: "offlineLive",
          state: "starting",
        })}
        workflowStatus="recordingStarting"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "取消启动" }));
    await waitFor(() => expect(onCancelStart).toHaveBeenCalledOnce());
  });

  it("clears an old start pending state after cancellation returns to the same setup identity", async () => {
    let resolveStart!: () => void;
    const onStart = vi.fn(() => new Promise<void>((resolve) => {
      resolveStart = resolve;
    }));
    const onCancelStart = vi.fn(async () => undefined);
    const common = {
      meetingId: "a".repeat(32),
      onCancelStart,
      onPause: vi.fn(),
      onResume: vi.fn(),
      onStart,
      onStop: vi.fn(),
      requestMicrophoneAccess: vi.fn(async () => ({ status: "granted" as const })),
    };
    const view = render(
      <LiveMeetingPage
        {...common}
        mutation={null}
        resource={resource({ sessionId: "same-session", state: "completed" })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());

    view.rerender(
      <LiveMeetingPage
        {...common}
        mutation="meeting-live-start"
        resource={resource({
          sessionId: "same-session",
          source: "offlineLive",
          state: "starting",
        })}
        workflowStatus="recordingStarting"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "取消启动" }));
    await waitFor(() => expect(onCancelStart).toHaveBeenCalledOnce());
    view.rerender(
      <LiveMeetingPage
        {...common}
        mutation={null}
        resource={resource({ sessionId: "same-session", state: "completed" })}
      />,
    );
    await act(async () => {
      resolveStart();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
  });

  it("keeps cancel-start retryable and explains a failed cancellation", async () => {
    const onCancelStart = vi.fn(async () => {
      throw new Error("injected failure");
    });
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation="meeting-live-start"
        onCancelStart={onCancelStart}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-starting",
          source: "offlineLive",
          state: "starting",
        })}
        workflowStatus="recordingStarting"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "取消启动" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("取消启动失败"));
    expect(screen.getByRole("button", { name: "取消启动" })).toBeEnabled();
  });

  it("restores an interrupted meeting from persisted workflow state", async () => {
    const onResume = vi.fn(async () => undefined);
    const onStop = vi.fn(async () => undefined);
    render(
      <LiveMeetingPage
        allowedActions={["resumeLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingKind="onlineLive"
        meetingTitle="意外中断的线上会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={onResume}
        onStart={vi.fn()}
        onStop={onStop}
        resource={resource()}
        workflowStatus="recordingInterrupted"
      />,
    );

    expect(screen.getByRole("heading", { name: "意外中断的线上会议" })).toBeVisible();
    expect(screen.getByRole("status", { name: "会议录制状态" }))
      .toHaveTextContent("录音意外中断");
    expect(screen.getByText("已保存的录音仍在本机，可继续追加或结束并保存。"))
      .toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "继续录制" }));
    await waitFor(() => expect(onResume).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "结束并保存" }));
    await waitFor(() => expect(onStop).toHaveBeenCalledOnce());
  });

  it("enables live controls only when the workflow allows each action", () => {
    render(
      <LiveMeetingPage
        allowedActions={["stopLive"]}
        meetingId={"a".repeat(32)}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "recording",
        })}
        workflowStatus="recording"
      />,
    );

    expect(screen.getByRole("button", { name: "暂停录制" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
  });

  it("waits for the authoritative workflow before leaving live controls after stop", async () => {
    let finishSaving!: () => void;
    const onStop = vi.fn(() => new Promise<void>((resolve) => {
      finishSaving = resolve;
    }));
    const view = render(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingTitle="上一场会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={onStop}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "recording",
          segments: [{
            startMs: 0,
            endMs: 1_000,
            speaker: "SPK0",
            text: "上一场会议的现场逐字稿",
          }],
        })}
        workflowStatus="recording"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止并保存" }));

    expect(onStop).toHaveBeenCalledOnce();
    expect(screen.getByRole("heading", { name: "上一场会议" })).toBeVisible();
    expect(screen.getByRole("status", { name: "会议录制状态" }))
      .toHaveTextContent("正在保存会议");
    expect(screen.queryByRole("button", { name: "暂停录制" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "停止并保存" })).not.toBeInTheDocument();

    view.rerender(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={onStop}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "stopping",
        })}
        workflowStatus={null}
      />,
    );
    expect(screen.getByRole("heading", { name: "开始一场现场会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();

    await act(async () => {
      finishSaving();
      await Promise.resolve();
    });
    view.rerender(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={onStop}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "stopping",
        })}
        workflowStatus={null}
      />,
    );
    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
  });

  it("lets a low-level stopping state outrank stale persisted recording", () => {
    render(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingSessionId="session-1"
        meetingTitle="正在保存的会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "stopping",
        })}
        workflowStatus="recording"
      />,
    );

    expect(screen.getByRole("status", { name: "会议录制状态" }))
      .toHaveTextContent("正在保存会议");
    expect(screen.queryByRole("button", { name: "暂停录制" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "停止并保存" })).not.toBeInTheDocument();
  });

  // Regression fixture: same-session recorder failure vs stale persisted workflow.
  // jsdom proves status/error/save controls, not actual microphone or IPC delivery.
  it.each(["recording", "recordingPaused"] as const)(
    "shows interrupted recording and allows saving when %s recorder fails",
    (workflowStatus) => {
      const onStop = vi.fn();
      render(<LiveMeetingPage
        allowedActions={["pauseLive", "resumeLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingSessionId="current-session"
        mutation={null}
        onPause={vi.fn()} onResume={vi.fn()} onStart={vi.fn()} onStop={onStop}
        resource={resource({
          errorCode: "postprocess_error", sessionId: "current-session",
          source: "offlineLive", state: "failed", elapsedMs: 397000,
          segments: [{startMs: 376000, endMs: 376514, text: "嗯", speaker: null}],
        })}
        workflowStatus={workflowStatus}
      />);
      expect(screen.getByRole("status", { name: "会议录制状态" }))
        .toHaveTextContent("录音意外中断");
      expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "postprocess_error");
      expect(screen.queryByRole("button", {name: "暂停录制"})).not.toBeInTheDocument();
      expect(screen.queryByRole("button", {name: "继续录制"})).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", {name: "结束并保存"}));
      expect(onStop).toHaveBeenCalledOnce();
    },
  );

  it("ignores stopping and failure state owned by a previous live session", () => {
    const view = render(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingSessionId="current-session"
        meetingTitle="当前会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "previous-session",
          source: "offlineLive",
          state: "stopping",
        })}
        workflowStatus="recording"
      />,
    );

    expect(screen.getByRole("button", { name: "暂停录制" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
    expect(screen.queryByText("正在保存会议")).not.toBeInTheDocument();

    view.rerender(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingSessionId="current-session"
        meetingTitle="当前会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          errorCode: "meeting_funasr_process_failed",
          sessionId: "previous-session",
          source: "offlineLive",
          state: "failed",
        })}
        workflowStatus="recording"
      />,
    );

    expect(screen.queryByText("录音器运行失败")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
  });

  it("does not let a stale completed low-level resource block the next meeting", () => {
    render(
      <LiveMeetingPage
        meetingId={null}
        meetingTitle="正在归档的会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "completed",
          recordingAvailable: true,
        })}
        workflowStatus={null}
      />,
    );

    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
    expect(screen.getByText("会议已保存；本次录音未识别到有效语音。"))
      .toBeVisible();
  });

  it("does not let an accepted stop mutation disable the next meeting", () => {
    render(
      <LiveMeetingPage
        blocksNewLive={false}
        meetingId={null}
        mutation="meeting-live-stop"
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource()}
        workflowStatus={null}
      />,
    );

    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
  });

  it("returns a failed formal save to setup without owning its recovery", async () => {
    const onStop = vi.fn(async () => {
      throw new Error("injected archive failure");
    });
    render(
      <LiveMeetingPage
        allowedActions={["pauseLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        meetingTitle="归档失败的会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={onStop}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "recording",
        })}
        workflowStatus="recording"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止并保存" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "会议保存失败，请到“会议纪要”查看并处理",
      ),
    );
    expect(screen.getByRole("heading", { name: "归档失败的会议" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试保存" })).not.toBeInTheDocument();
  });

  it("does not show an old session control failure on a new session", async () => {
    let rejectStop!: (error: unknown) => void;
    const onStop = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectStop = reject;
    }));
    const common = {
      allowedActions: ["pauseLive", "stopLive"] satisfies MeetingAllowedAction[],
      mutation: null,
      onPause: vi.fn(),
      onResume: vi.fn(),
      onStart: vi.fn(),
      onStop,
      workflowStatus: "recording" as const,
    };
    const view = render(
      <LiveMeetingPage
        {...common}
        meetingId={"a".repeat(32)}
        resource={resource({ sessionId: "session-a", source: "offlineLive", state: "recording" })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "停止并保存" }));
    expect(onStop).toHaveBeenCalledOnce();
    view.rerender(
      <LiveMeetingPage
        {...common}
        meetingId={"b".repeat(32)}
        resource={resource({ sessionId: "session-b", source: "offlineLive", state: "recording" })}
      />,
    );
    await act(async () => {
      rejectStop(new LocalApiError(409, {
        code: "old_session_stop_failed",
        message: "The old session could not stop.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "session A was replaced", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止并保存" })).toBeEnabled();
  });

  it("enables a new meeting after recording landing without waiting for background publication", async () => {
    const onStart = vi.fn(async () => undefined);
    render(
      <LiveMeetingPage
        meetingId={"a".repeat(32)}
        meetingTitle="上一场会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        requestMicrophoneAccess={async () => ({ status: "granted" })}
        resource={resource({
          recordingAvailable: true,
          sessionId: "previous-session",
          source: "offlineLive",
          state: "completed",
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "开始录制" }));

    await waitFor(() => expect(onStart).toHaveBeenCalledWith({ kind: "offlineLive" }));
  });

  it("describes a completed silent recording without calling it a processing failure", () => {
    render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          recordingAvailable: true,
          sessionId: "silent-session",
          source: "offlineLive",
          state: "completed",
        })}
      />,
    );

    expect(screen.getByText(/未识别到有效语音/)).toBeVisible();
    expect(screen.queryByText("会议处理失败")).not.toBeInTheDocument();
  });

  it.each([
    ["recording", "暂停录制", "暂停录音失败"],
    ["paused", "继续录制", "继续录音失败"],
  ] as const)("keeps %s controls retryable when the action fails", async (
    state,
    actionName,
    failureMessage,
  ) => {
    const failure = Promise.reject(new Error("injected control failure"));
    void failure.catch(() => undefined);
    const onPause = vi.fn(() => failure);
    const onResume = vi.fn(() => failure);
    render(
      <LiveMeetingPage
        allowedActions={state === "recording"
          ? ["pauseLive", "stopLive"]
          : ["resumeLive", "stopLive"]}
        meetingId={"a".repeat(32)}
        mutation={null}
        onPause={onPause}
        onResume={onResume}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state,
        })}
        workflowStatus={state === "recording" ? "recording" : "recordingPaused"}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: actionName }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(failureMessage),
    );
    expect(screen.getByRole("button", { name: actionName })).toBeEnabled();
    expect(state === "recording" ? onPause : onResume).toHaveBeenCalledOnce();
  });

  it("resets a completed meeting to setup without rendering the saved transcript", async () => {
    const view = render(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource()}
      />,
    );
    fireEvent.change(screen.getByLabelText("会议标题（可选）"), {
      target: { value: "上一场会议" },
    });

    view.rerender(
      <LiveMeetingPage
        meetingId={"a".repeat(32)}
        meetingTitle="上一场会议"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "recording",
        })}
        workflowStatus="recording"
      />,
    );
    view.rerender(
      <LiveMeetingPage
        meetingId={null}
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-1",
          source: "offlineLive",
          state: "completed",
          segments: [{
            startMs: 0,
            endMs: 1_000,
            speaker: "SPK0",
            text: "不应继续展示的上一场内容",
          }],
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "开始录制" })).toBeVisible();
    expect(screen.getByText(
      "会议已保存，可在“会议纪要”中生成高质量逐字稿和纪要。",
    )).toBeVisible();
    expect(screen.queryByText("不应继续展示的上一场内容")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByLabelText("会议标题（可选）")).toHaveValue(""),
    );
  });

  it("returns low-level failed or aborted starts to the setup form", () => {
    const view = render(
      <LiveMeetingPage
        meetingId={"a".repeat(32)}
        meetingSessionId="session-failed-start"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          errorCode: "meeting_funasr_spawn_failed",
          sessionId: "session-failed-start",
          source: "offlineLive",
          state: "failed",
        })}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("会议转写组件无法启动");
    expect(screen.getByRole("button", { name: "开始录制" })).toBeVisible();

    view.rerender(
      <LiveMeetingPage
        meetingId={"a".repeat(32)}
        meetingSessionId="session-failed-start"
        mutation={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStart={vi.fn()}
        onStop={vi.fn()}
        resource={resource({
          sessionId: "session-failed-start",
          source: "offlineLive",
          state: "aborted",
        })}
      />,
    );
    expect(screen.getByRole("heading", { name: "开始一场现场会议" })).toBeVisible();
  });

});

function resource(
  overrides: Partial<MeetingTranscriptionResource> = {},
): MeetingTranscriptionResource {
  return {
    sessionId: null,
    source: null,
    state: "idle",
    elapsedMs: 0,
    inputName: null,
    progress: null,
    segments: [],
    transcriptPath: null,
    recordingPaths: [],
    recordingAvailable: false,
    errorCode: null,
    ...overrides,
  };
}

function diagnosticError(code: string, rawMessage: string): LocalApiError {
  return new LocalApiError(409, {
    code,
    message: "Meeting live start was rejected.",
    action: "Reconnect the meeting runtime and retry.",
    diagnostic: {
      source: "local-core",
      rawCode: "MEETING_RUNTIME_REJECTED",
      rawMessage,
      rawAction: "restart the local FunASR worker",
    },
  });
}
