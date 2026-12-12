import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  MeetingDetailResource,
  MeetingSummaryResource,
  MeetingWorkflowResource,
} from "../../local-backend/meeting";
import { initialMeetingState } from "../../state/meeting";
import { idleMeetingTranscription } from "../../state/meeting-transcription";
import type { MeetingFeatureBinding } from "./binding";
import { MeetingFeature } from "./MeetingFeature";

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("MeetingFeature", () => {
  it("refreshes a recovering meeting while visible and stops after recovery or navigation", async () => {
    vi.useFakeTimers();
    const binding = meetingBinding();
    binding.state.readFailure = { status: 503, code: "meeting_recovering", message: "recovering", action: null, retryable: true, diagnostic: null };
    const p = { binding, interactions: [], models: [], onModelChange: vi.fn(), onOpenProviderSettings: vi.fn(), onRespond: vi.fn(), selectedModelId: null, showReasoning: true, threads: {} };
    const view = render(<MeetingFeature {...p} active />);
    expect(screen.getByRole("alert")).toHaveTextContent("会议录音正在后台恢复");
    expect(binding.actions.visit).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(binding.actions.visit).toHaveBeenCalledTimes(2);
    view.rerender(<MeetingFeature {...p} active={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(binding.actions.visit).toHaveBeenCalledTimes(2);
    view.rerender(<MeetingFeature {...p} active />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(binding.actions.visit).toHaveBeenCalledTimes(3);
    binding.state.readFailure = null;
    view.rerender(<MeetingFeature {...p} active />);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(binding.actions.visit).toHaveBeenCalledTimes(3);
  });

  it("keeps the active meeting controls when filtering hides its list row", () => {
    const binding = meetingBinding();
    const active = {
      ...liveMeeting("active"),
      workflow: {
        primary: "recording" as const,
        errorCode: null,
        allowedActions: ["pauseLive", "stopLive"],
        blocksNewLive: true,
      } satisfies MeetingWorkflowResource,
    };
    binding.state.list = [active];
    const view = render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "session-live",
          state: "recording",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    binding.state.list = [];
    view.rerender(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "session-live",
          state: "recording",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByText("暂停录制")).toBeInTheDocument();
  });

  it("shows the complete localized unavailable failure on the default live surface", () => {
    const binding = meetingBinding();
    binding.state.readFailure = {
      status: 503,
      code: "meeting_unavailable",
      message: "会议功能暂时不可用。",
      action: "请重启 Cata 后重试。",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "MEETING_PORT_UNAVAILABLE",
        rawMessage: "meeting port was not attached",
        rawAction: "restart the desktop host",
      },
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "meeting_unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent("会议功能暂时不可用。");
    expect(screen.getByRole("alert")).toHaveTextContent("请重启 Cata 后重试。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("MEETING_PORT_UNAVAILABLE");
    expect(screen.getByRole("alert")).not.toHaveTextContent("meeting port was not attached");
    expect(screen.getByLabelText("原始错误信息")).not.toBeVisible();
  });

  it("uses accessible Workbench tabs and preserves the selected tab while inactive", () => {
    const binding = meetingBinding();
    const view = render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    const live = screen.getByRole("tab", { name: "现场会议" });
    fireEvent.keyDown(live, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "会议纪要" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tabpanel", { name: "会议纪要" })).toBeVisible();

    view.rerender(
      <MeetingFeature
        active={false}
        binding={binding}
        interactions={[]}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );
    view.rerender(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );
    expect(screen.getByRole("tab", { name: "会议纪要" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(binding.actions.visit).toHaveBeenCalledOnce();
  });

  it("does not let an ended selected meeting occupy the live workspace", () => {
    const binding = meetingBinding();
    const ended = liveMeeting("ended");
    binding.state = {
      ...binding.state,
      list: [ended],
      selectedId: ended.meetingId,
      selected: {
        ...ended,
        sourcesConfirmed: true,
        sourcesFrozen: false,
        sources: [],
        segments: [],
        transcript: null,
        recordings: [],
        minuteVersions: [],
      },
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "stale-session",
          source: "offlineLive",
          state: "recording",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("heading", { name: "开始一场现场会议" })).toBeVisible();
    expect(screen.queryByRole("status", { name: "会议录制状态" })).not.toBeInTheDocument();
  });

  it("does not show a historical low-level failure on the new-meeting setup", () => {
    const binding = meetingBinding();

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "stale-session",
          source: "offlineLive",
          state: "failed",
          errorCode: "meeting_funasr_process_failed",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("heading", { name: "开始一场现场会议" })).toBeVisible();
    expect(screen.queryByText("录音器运行失败")).not.toBeInTheDocument();
  });

  it("routes a recoverable interrupted meeting back into the live workspace", () => {
    const binding = meetingBinding();
    const interrupted: MeetingSummaryResource & MeetingDetailResource = {
      ...liveMeeting("interrupted"),
      live: {
        sessionId: "session-interrupted",
        errorCode: "live_recording_interrupted",
        retryable: false,
        state: "interrupted",
        draftTranscriptState: "pending",
        draftTranscriptError: null,
      },
      workflow: {
        primary: "recordingInterrupted",
        errorCode: "live_recording_interrupted",
        allowedActions: ["rename", "resumeLive", "stopLive"],
        blocksNewLive: true,
      },
    };
    binding.state = {
      ...binding.state,
      list: [interrupted],
      selectedId: interrupted.meetingId,
      selected: interrupted,
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("heading", { name: "已经结束的会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: "继续录制" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "结束并保存" })).toBeEnabled();
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    expect(screen.getByRole("region", { name: "会议基本信息" }))
      .toHaveTextContent("录音可继续");
    expect(screen.getByRole("button", { name: "前往现场会议" })).toBeVisible();
    expect(screen.queryByText(/错误代码/)).not.toBeInTheDocument();
  });

  it("returns a failed meeting save to setup without exposing recovery in the live tab", () => {
    const binding = meetingBinding();
    const interrupted: MeetingSummaryResource & MeetingDetailResource = {
      ...liveMeeting("interrupted"),
      live: {
        sessionId: "session-failed-save",
        errorCode: "live_recording_archive_failed",
        retryable: true,
        state: "interrupted" as const,
        draftTranscriptState: "pending",
        draftTranscriptError: null,
      },
      workflow: {
        primary: "saveFailed",
        errorCode: "live_recording_archive_failed",
        allowedActions: ["rename", "retryLiveSave", "trash"],
        blocksNewLive: false,
      },
    };
    binding.state = {
      ...binding.state,
      list: [interrupted],
      selectedId: interrupted.meetingId,
      selected: interrupted,
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          recordingAvailable: true,
          sessionId: "completed-session",
          source: "offlineLive",
          state: "completed",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("heading", { name: "开始一场现场会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "重试保存" })).not.toBeInTheDocument();
    expect(binding.actions.startLive).not.toHaveBeenCalled();
  });

  it("allows a new live meeting while the ended meeting saves in the background", () => {
    const binding = meetingBinding();
    const saving: MeetingSummaryResource & MeetingDetailResource = {
      ...liveMeeting("active"),
      workflow: {
        primary: "saving",
        errorCode: null,
        allowedActions: ["rename"],
        blocksNewLive: false,
      },
    };
    binding.state = {
      ...binding.state,
      list: [saving],
      selectedId: saving.meetingId,
      selected: saving,
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "saving-session",
          source: "offlineLive",
          state: "stopping",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("button", { name: "开始录制" })).toBeEnabled();
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    expect(screen.getByRole("status")).toHaveTextContent("正在保存");
  });

  it("blocks a new live meeting while authoritative finalization is incomplete", () => {
    const binding = meetingBinding();
    const saving: MeetingSummaryResource & MeetingDetailResource = {
      ...liveMeeting("active"),
      workflow: {
        primary: "saving",
        errorCode: null,
        allowedActions: ["rename"],
        blocksNewLive: true,
      },
    };
    binding.state = {
      ...binding.state,
      list: [saving],
      selectedId: saving.meetingId,
      selected: saving,
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "saving-session",
          source: "offlineLive",
          state: "stopping",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    expect(screen.getByRole("heading", { name: "正在保存当前会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: "开始录制" })).toBeDisabled();
    expect(screen.getByText(/保存完成后才能开始下一场/)).toBeVisible();
  });

  it("keeps a generating meeting in Minutes while another meeting owns Live", () => {
    const binding = meetingBinding();
    const live = {
      ...liveMeeting("active"),
      meetingId: "a".repeat(32),
      title: "现场会议 A",
      workflow: {
        primary: "recording",
        errorCode: null,
        allowedActions: ["rename", "pauseLive", "stopLive"],
        blocksNewLive: true,
      } satisfies MeetingWorkflowResource,
    };
    const generating = {
      ...liveMeeting("ended"),
      meetingId: "b".repeat(32),
      title: "历史会议 B",
      activeJob: {
        jobId: "c".repeat(32),
        stage: "minutes" as const,
        state: "running" as const,
      },
      workflow: {
        primary: "generatingMinutes",
        errorCode: null,
        allowedActions: ["rename", "stopJob"],
        blocksNewLive: false,
      } satisfies MeetingWorkflowResource,
    };
    binding.state = {
      ...binding.state,
      list: [live, generating],
      selectedId: null,
      selected: null,
    };

    render(
      <MeetingFeature
        active
        binding={binding}
        interactions={[]}
        meetingTranscription={{
          ...idleMeetingTranscription(),
          sessionId: "live-session",
          source: "offlineLive",
          state: "recording",
        }}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId={null}
        showReasoning
        threads={{}}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    expect(screen.getByRole("button", { name: /历史会议 B/ }))
      .toHaveTextContent("纪要生成中");
    fireEvent.click(screen.getByRole("tab", { name: "现场会议" }));
    expect(screen.getByText("会议正在录制")).toBeVisible();
  });
});

function meetingBinding(): MeetingFeatureBinding {
  return {
    state: initialMeetingState(),
    actions: {
      abandonJob: vi.fn(),
      addSources: vi.fn(),
      clearSelection: vi.fn(),
      confirmSources: vi.fn(),
      continueJob: vi.fn(),
      editMinutes: vi.fn(),
      generate: vi.fn(),
      import: vi.fn(),
      pauseLive: vi.fn(),
      permanentlyDelete: vi.fn(),
      removeSource: vi.fn(),
      rename: vi.fn(),
      replyJob: vi.fn(),
      restore: vi.fn(),
      resumeLive: vi.fn(),
      retryLiveSave: vi.fn(),
      select: vi.fn(async () => undefined),
      setQuery: vi.fn(),
      setTrash: vi.fn(),
      startLive: vi.fn(),
      stopJob: vi.fn(),
      stopLive: vi.fn(),
      trash: vi.fn(),
      visit: vi.fn(async () => undefined),
    },
  };
}

function liveMeeting(
  lifecycle: MeetingSummaryResource["lifecycle"],
): MeetingSummaryResource & MeetingDetailResource {
  return {
    meetingId: "a".repeat(32),
    title: "已经结束的会议",
    kind: "offlineLive",
    lifecycle,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    endedAtMs: lifecycle === "ended" ? 2_000 : null,
    sourceCount: 2,
    recordingCount: 1,
    activeJob: null,
    sourcesConfirmed: true,
    sourcesFrozen: false,
    sources: [],
    segments: [],
    transcript: null,
    recordings: [],
    minuteVersions: [],
    live: null,
    workflow: {
      primary: "readyToGenerate",
      errorCode: null,
      allowedActions: ["rename", "editSources", "generateMinutes", "trash"],
      blocksNewLive: false,
    },
  };
}
