import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  InteractionResponse,
  PendingInteraction,
  ThreadResource,
} from "../../../local-backend/contracts";
import type {
  MeetingDetailResource,
  MeetingSummaryResource,
  MinuteVersionResource,
} from "../../../local-backend/meeting";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { initialMeetingState } from "../../../state/meeting";
import type { MeetingFeatureBinding } from "../binding";
import { MeetingMinutesPage } from "./MeetingMinutesPage";

const pickMeetingAttachments = vi.hoisted(() => vi.fn());
const exportMeeting = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/turn-attachment-picker", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../platform/turn-attachment-picker")
  >();
  return {
    ...actual,
    pickTurnAttachments: pickMeetingAttachments,
  };
});
vi.mock("../../../platform/meeting-file-export", () => ({
  exportMeetingFile: exportMeeting,
}));

vi.mock("../../preview/DocumentPreview", () => ({
  DocumentPreview: ({ target }: { target: { name: string } }) => (
    <div aria-label={`文档内容：${target.name}`} />
  ),
}));

afterEach(() => {
  cleanup();
  exportMeeting.mockReset();
});

describe("MeetingMinutesPage", () => {
  it("resets generation draft state when the selected meeting changes", () => {
    const meetingA = detail();
    const meetingB = { ...detail(), meetingId: "b".repeat(32), title: "第二场会议" };
    const view = renderPage(binding(meetingA));
    fireEvent.change(screen.getByLabelText("补充要求（可选）"), {
      target: { value: "只属于会议 A 的要求" },
    });

    view.rerender(minutesPage(binding(meetingB)));

    expect(screen.getByLabelText("补充要求（可选）")).toHaveValue("");
  });

  it("does not show an older meeting export failure on the newly selected meeting", async () => {
    let rejectExport!: (error: unknown) => void;
    exportMeeting.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectExport = reject;
    }));
    const meetingA = { ...detail(), minuteVersions: [version()] };
    const meetingB = {
      ...detail(),
      meetingId: "b".repeat(32),
      minuteVersions: [version()],
      title: "第二场会议",
    };
    const view = renderPage(binding(meetingA));
    fireEvent.click(screen.getByRole("button", { name: "下载高质量逐字稿" }));
    expect(exportMeeting).toHaveBeenCalledOnce();

    view.rerender(minutesPage(binding(meetingB)));
    await act(async () => {
      rejectExport(new LocalApiError(409, {
        code: "old_meeting_export_failed",
        message: "Meeting A export failed.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "meeting A file lease expired", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.getByRole("heading", { name: "第二场会议" })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps meeting export single-flight until the native operation settles", async () => {
    let resolveExport!: () => void;
    exportMeeting.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveExport = resolve;
    }));
    renderPage(binding({ ...detail(), minuteVersions: [version()] }));
    const download = screen.getByRole("button", { name: "下载高质量逐字稿" });

    fireEvent.click(download);
    fireEvent.click(download);

    expect(exportMeeting).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "下载高质量逐字稿" })).toBeDisabled();
    await act(async () => {
      resolveExport();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "下载高质量逐字稿" })).toBeEnabled();
  });

  it("shows the complete retained read failure", () => {
    const featureBinding = binding(detail());
    featureBinding.state.readFailure = {
      status: 503,
      code: "meeting_list_failed",
      message: "Meetings could not be loaded.",
      action: "Reconnect Cata Local Backend and retry.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "MEETING_STORE_OFFLINE",
        rawMessage: "meeting projection database was unavailable",
        rawAction: null,
      },
    };

    renderPage(featureBinding);

    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "meeting_list_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("meeting projection database was unavailable");
  });

  it("shows a save failure before source confirmation", () => {
    renderPage(binding({
      ...detail(),
      sourcesConfirmed: false,
      workflow: {
        primary: "saveFailed",
        errorCode: "live_recording_archive_failed",
        allowedActions: ["rename", "retryLiveSave", "trash"],
        blocksNewLive: false,
      },
    }));

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("保存失败");
    expect(notice).toHaveTextContent("录音已保存，但未能加入本次会议。");
    expect(notice).not.toHaveTextContent("live_recording_archive_failed");
    expect(screen.getByRole("button", { name: "重试保存" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认资料顺序" }))
      .not.toBeInTheDocument();
  });

  it("shows the exact retry-save operation failure", () => {
    const featureBinding = binding({
      ...detail(),
      workflow: {
        primary: "saveFailed",
        errorCode: "live_recording_archive_failed",
        allowedActions: ["rename", "retryLiveSave", "trash"],
        blocksNewLive: false,
      },
    });
    featureBinding.state.operationError = {
      name: "meeting-live-retry-save",
      failure: operationFailure(
        "meeting_retry_save_failed",
        "archive owner rejected the retry",
      ),
    };

    renderPage(featureBinding);

    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "meeting_retry_save_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("archive owner rejected the retry");
  });

  it("shows the exact edit operation failure after the drawer closes", () => {
    const featureBinding = binding(detail());
    featureBinding.state.operationError = {
      name: "meeting-edit",
      failure: operationFailure(
        "meeting_edit_failed",
        "minutes edit worker rejected the request",
      ),
    };

    renderPage(featureBinding);

    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "meeting_edit_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("minutes edit worker rejected the request");
  });

  it("shows an active recording in the minutes list and blocks premature actions", () => {
    const onGoToLive = vi.fn();
    renderPage(binding({
      ...detail(),
      workflow: {
        primary: "recording",
        errorCode: null,
        allowedActions: ["rename", "pauseLive", "stopLive"],
        blocksNewLive: true,
      },
    }), { onGoToLive });

    expect(screen.getByRole("button", { name: /季度复盘/ }))
      .toHaveTextContent("录音中");
    expect(screen.getByText("会议正在录制，结束后才能处理资料和生成纪要。"))
      .toBeVisible();
    expect(screen.queryByRole("button", { name: "生成会议纪要" }))
      .not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "前往现场会议" }));
    expect(onGoToLive).toHaveBeenCalledOnce();
  });

  it("uses the approved two-column list and compact detail without a chat workspace", () => {
    const current = detail();
    current.sources[1] = {
      ...current.sources[1]!,
      mediaType: "transcript",
      originalName: "notes.md",
    };
    renderPage(binding(current));

    expect(screen.getByRole("searchbox", { name: "搜索会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: "导入会议" })).toBeVisible();
    expect(screen.getByRole("button", { name: /季度复盘/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "回收站" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "会议基本信息" })).toHaveTextContent("导入内容");
    expect(screen.getByRole("region", { name: "会议基本信息" })).toHaveTextContent("1 份录音");
    expect(screen.getByRole("region", { name: "会议基本信息" })).toHaveTextContent("1 份逐字稿");
    expect(screen.getByRole("region", { name: "会议基本信息" }))
      .not.toHaveTextContent("4 份导入资料");
    expect(screen.getByRole("region", { name: "会议基本信息" })).toHaveTextContent("已有高质量逐字稿");
    expect(screen.queryByText("侧边聊天")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/发送消息|描述你想完成的任务/)).not.toBeInTheDocument();
  });

  it("describes an interrupted live recording from the authoritative workflow", () => {
    const interrupted: MeetingDetailResource = {
      ...detail(),
      kind: "offlineLive" as const,
      lifecycle: "interrupted" as const,
      title: "意外中断的现场会议",
      workflow: {
        primary: "saveFailed",
        errorCode: "live_recording_unavailable",
        allowedActions: ["rename", "trash"],
        blocksNewLive: false,
      },
    };
    renderPage(binding(interrupted));

    expect(screen.getByRole("button", { name: /意外中断的现场会议/ }))
      .toHaveTextContent("保存失败");
    expect(screen.getByRole("status")).toHaveTextContent("录音无法恢复");
    expect(screen.queryByRole("button", { name: "重试保存" })).not.toBeInTheDocument();
    expect(screen.queryByText(/错误代码/)).not.toBeInTheDocument();
    expect(screen.queryByText("待继续")).not.toBeInTheDocument();
  });

  it("offers recording-save recovery only for the exact retryable live failure", async () => {
    const current: MeetingDetailResource = {
      ...detail(),
      kind: "offlineLive" as const,
      lifecycle: "interrupted" as const,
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
    const featureBinding = binding(current);
    renderPage(featureBinding);

    expect(screen.getByRole("status")).toHaveTextContent("保存失败");
    expect(screen.getByRole("status"))
      .toHaveTextContent("录音已保存，但未能加入本次会议。");
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));

    await waitFor(() => expect(featureBinding.actions.retryLiveSave).toHaveBeenCalledWith(
      current.meetingId,
    ));
  });

  it("does not infer missing speech from the absence of a live draft", () => {
    renderPage(binding({
      ...detail(),
      kind: "offlineLive",
      lifecycle: "ended",
      live: {
        sessionId: "session-completed",
        errorCode: null,
        retryable: false,
        state: "completed",
        draftTranscriptState: "completed",
        draftTranscriptError: null,
      },
      sources: detail().sources.filter((source) => source.role !== "liveDraftTranscript"),
    }));

    expect(screen.queryByText(/未识别到有效语音/)).not.toBeInTheDocument();
    expect(screen.queryByText("会议处理失败")).not.toBeInTheDocument();
  });

  it("wires list rename and archive through the Meeting binding", async () => {
    const featureBinding = binding(detail());
    renderPage(featureBinding);

    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const nameInput = await screen.findByRole("textbox", { name: "会议名称" });
    fireEvent.change(nameInput, {
      target: { value: "董事会复盘" },
    });
    fireEvent.keyDown(nameInput, { key: "Enter" });
    await waitFor(() => expect(featureBinding.actions.rename).toHaveBeenCalledWith(
      detail().meetingId,
      "董事会复盘",
    ));

    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    await waitFor(() => expect(featureBinding.actions.trash).toHaveBeenCalledWith(
      detail().meetingId,
    ));
    expect(featureBinding.actions.clearSelection).toHaveBeenCalled();
  });

  it("shows an active-work conflict as an archive error", async () => {
    const featureBinding = binding(detail());
    featureBinding.actions.trash = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "meeting_conflict",
        message: "The meeting changed or already has active work.",
        action: "Refresh the meeting before retrying.",
      });
    });
    renderPage(featureBinding);

    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "会议仍有未完成任务，请先放弃任务后再归档。",
    );
    expect(screen.queryByText("会议数据载入失败，请稍后重试。"))
      .not.toBeInTheDocument();
  });

  it("shows a retryable message when archiving fails", async () => {
    const featureBinding = binding(detail());
    featureBinding.actions.trash = vi.fn(async () => {
      throw new Error("disk failure");
    });
    renderPage(featureBinding);

    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "未能归档会议，请重试。",
    );
  });

  it("does not show a pending archive failure after selecting another meeting", async () => {
    let rejectTrash!: (error: unknown) => void;
    const meetingA = detail();
    const featureBinding = binding(meetingA);
    featureBinding.actions.trash = vi.fn(() => new Promise<MeetingDetailResource>((_resolve, reject) => {
      rejectTrash = reject;
    }));
    const view = renderPage(featureBinding);
    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    const meetingB = { ...detail(), meetingId: "b".repeat(32), title: "第二场会议" };
    view.rerender(minutesPage(binding(meetingB)));

    await act(async () => {
      rejectTrash(new LocalApiError(409, {
        code: "old_trash_failed",
        message: "Meeting A trash failed.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "meeting A trash lease expired", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not clear the selected meeting after trashing a different list row", async () => {
    const meetingA = detail();
    const meetingB = { ...detail(), meetingId: "b".repeat(32), title: "第二场会议" };
    const featureBinding = binding(meetingB);
    featureBinding.state.list = [binding(meetingA).state.list[0]!, ...featureBinding.state.list];
    featureBinding.actions.trash = vi.fn(async () => meetingA);
    renderPage(featureBinding);

    fireEvent.contextMenu(screen.getByRole("button", { name: /季度复盘/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    await waitFor(() => expect(featureBinding.actions.trash).toHaveBeenCalledWith(
      meetingA.meetingId,
    ));

    expect(featureBinding.actions.clearSelection).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "第二场会议" })).toBeVisible();
  });

  it("does not run restore follow-up actions after another trashed meeting is selected", async () => {
    let resolveRestore!: (meeting: MeetingDetailResource) => void;
    const meetingA = trashedDetail("a", "已删除会议 A");
    const bindingA = trashBinding(meetingA);
    bindingA.actions.restore = vi.fn(() => new Promise<MeetingDetailResource>((resolve) => {
      resolveRestore = resolve;
    }));
    const view = renderPage(bindingA);

    fireEvent.click(screen.getByRole("button", { name: "恢复会议" }));
    expect(bindingA.actions.restore).toHaveBeenCalledWith(meetingA.meetingId);
    const meetingB = trashedDetail("b", "已删除会议 B");
    view.rerender(minutesPage(trashBinding(meetingB)));
    await act(async () => {
      resolveRestore(meetingA);
      await Promise.resolve();
    });

    expect(bindingA.actions.setTrash).not.toHaveBeenCalled();
    expect(bindingA.actions.select).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "已删除会议 B" })).toBeVisible();
  });

  it("does not clear a newer trash selection after an old permanent delete settles", async () => {
    let resolveDelete!: (meeting: MeetingDetailResource) => void;
    const meetingA = trashedDetail("a", "已删除会议 A");
    const bindingA = trashBinding(meetingA);
    bindingA.actions.permanentlyDelete = vi.fn(() => new Promise<MeetingDetailResource>((resolve) => {
      resolveDelete = resolve;
    }));
    const view = renderPage(bindingA);

    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "永久删除会议" }))
      .getByRole("button", { name: "确认永久删除" }));
    const meetingB = trashedDetail("b", "已删除会议 B");
    view.rerender(minutesPage(trashBinding(meetingB)));
    await act(async () => {
      resolveDelete(meetingA);
      await Promise.resolve();
    });

    expect(bindingA.actions.clearSelection).not.toHaveBeenCalled();
    expect(bindingA.actions.setTrash).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "已删除会议 B" })).toBeVisible();
  });

  it("retires a pending restore when leaving the trash view", async () => {
    let resolveRestore!: (meeting: MeetingDetailResource) => void;
    const meeting = trashedDetail("a", "已删除会议 A");
    const featureBinding = trashBinding(meeting);
    featureBinding.actions.restore = vi.fn(() => new Promise<MeetingDetailResource>((resolve) => {
      resolveRestore = resolve;
    }));
    renderPage(featureBinding);

    fireEvent.click(screen.getByRole("button", { name: "恢复会议" }));
    fireEvent.click(screen.getByRole("button", { name: "返回会议列表" }));
    await act(async () => {
      resolveRestore(meeting);
      await Promise.resolve();
    });

    expect(featureBinding.actions.setTrash).toHaveBeenCalledTimes(1);
    expect(featureBinding.actions.setTrash).toHaveBeenCalledWith(false);
    expect(featureBinding.actions.select).not.toHaveBeenCalled();
  });

  it("replaces the first-generation form with a truthful job state after acceptance", async () => {
    const current = detail();
    const featureBinding = binding(current);
    featureBinding.actions.generate = vi.fn(async () => ({
      ...current,
      activeJob: {
        createdAtMs: 2,
        errorCode: null,
        jobId: "b".repeat(32),
        kind: "initialMinutes",
        modelId: "deepseek/deepseek-v4-pro",
        reasoningEffort: "xhigh",
        stage: "highQualityTranscript",
        state: "running",
        threadId: "thread-1",
        turnIds: ["turn-1"],
        updatedAtMs: 2,
      },
    } satisfies MeetingDetailResource));
    renderPage(featureBinding);

    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));

    expect(await screen.findByText("高质量逐字稿生成中")).toBeVisible();
    expect(screen.queryByRole("button", { name: "生成会议纪要" })).not.toBeInTheDocument();
    expect(featureBinding.actions.generate).toHaveBeenCalledWith(
      current.meetingId,
      expect.objectContaining({ outputs: ["detailed"] }),
    );
  });

  it("keeps the newer meeting accepted job when an older generation settles last", async () => {
    let resolveA!: (meeting: MeetingDetailResource) => void;
    let resolveB!: (meeting: MeetingDetailResource) => void;
    const meetingA = detail();
    const bindingA = binding(meetingA);
    bindingA.actions.generate = vi.fn(() => new Promise<MeetingDetailResource>((resolve) => {
      resolveA = resolve;
    }));
    const view = renderPage(bindingA);
    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));

    const meetingB = { ...detail(), meetingId: "b".repeat(32), title: "第二场会议" };
    const bindingB = binding(meetingB);
    bindingB.actions.generate = vi.fn(() => new Promise<MeetingDetailResource>((resolve) => {
      resolveB = resolve;
    }));
    view.rerender(minutesPage(bindingB));
    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));
    await act(async () => {
      resolveB(detailWithJob(meetingB, "b", "minutes"));
      await Promise.resolve();
    });
    expect(screen.getByLabelText("会议生成过程")).toHaveTextContent("会议纪要生成中");

    await act(async () => {
      resolveA(detailWithJob(meetingA, "a", "highQualityTranscript"));
      await Promise.resolve();
    });
    expect(screen.getByLabelText("会议生成过程")).toHaveTextContent("会议纪要生成中");
    expect(screen.queryByRole("button", { name: "生成会议纪要" })).not.toBeInTheDocument();
  });

  it("clears preview on back, meeting switch, tab switch, or leaving Meeting", () => {
    const current = {
      ...detail(),
      minuteVersions: [version()],
    };
    const featureBinding = binding(current);
    const view = renderPage(featureBinding);

    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    expect(screen.getByRole("region", { name: "会议文件预览" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回文件列表" }));
    expect(screen.queryByRole("region", { name: "会议文件预览" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    const other = {
      ...current,
      meetingId: "c".repeat(32),
      title: "另一场会议",
    };
    view.rerender(
      <MeetingMinutesPage
        active
        binding={binding(other)}
        interactions={[]}
        meetingTranscription={idleTranscription}
        models={models}
        onGoToLive={vi.fn()}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId="deepseek/deepseek-v4-pro"
        showReasoning
        threads={{}}
      />,
    );
    expect(screen.queryByRole("region", { name: "会议文件预览" })).not.toBeInTheDocument();

    view.rerender(
      <MeetingMinutesPage
        active={false}
        binding={binding(other)}
        interactions={[]}
        meetingTranscription={idleTranscription}
        models={models}
        onGoToLive={vi.fn()}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onRespond={vi.fn()}
        selectedModelId="deepseek/deepseek-v4-pro"
        showReasoning
        threads={{}}
      />,
    );
    expect(screen.queryByRole("region", { name: "会议文件预览" })).not.toBeInTheDocument();
  });

  it("keeps one preview beside the AI edit drawer, then shows generation after submit", () => {
    const current = {
      ...detail(),
      minuteVersions: [version()],
    };
    const featureBinding = binding(current);
    featureBinding.actions.editMinutes = vi.fn(() => (
      new Promise<MeetingDetailResource>(() => undefined)
    ));
    renderPage(featureBinding);

    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    fireEvent.click(screen.getByRole("button", { name: "AI 修改" }));
    expect(screen.getAllByLabelText("文档内容：minutes.docx")).toHaveLength(1);
    expect(screen.getByRole("complementary", { name: "AI 修改会议纪要" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("修改要求"), {
      target: { value: "突出行动项" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(screen.queryByRole("complementary", { name: "AI 修改会议纪要" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "会议文件预览" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("会议生成过程")).toHaveTextContent("会议纪要生成中");
    expect(screen.getByRole("region", { name: "会议文件" })).toBeVisible();
    expect(featureBinding.actions.editMinutes).toHaveBeenCalledWith(
      current.meetingId,
      version().versionId,
      expect.objectContaining({ prompt: "突出行动项" }),
    );
  });

  it("restores focus to AI edit after the drawer is cancelled", () => {
    renderPage(binding({
      ...detail(),
      minuteVersions: [version()],
    }));

    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    const editButton = screen.getByRole("button", { name: "AI 修改" });
    fireEvent.click(editButton);
    fireEvent.click(screen.getByRole("button", { name: "关闭 AI 修改" }));

    expect(screen.queryByRole("complementary", { name: "AI 修改会议纪要" }))
      .not.toBeInTheDocument();
    expect(editButton).toHaveFocus();
  });

  it("streams only the current Job Agent output and exposes stop without activating the Thread", () => {
    const current: MeetingDetailResource = {
      ...detail(),
      activeJob: meetingJob(),
      workflow: {
        ...detail().workflow,
        allowedActions: ["rename", "stopJob"],
        primary: "generatingMinutes",
      },
    };
    const featureBinding = binding(current);
    const onRespond = vi.fn(async (
      _interaction: PendingInteraction,
      _response: InteractionResponse,
    ) => undefined);
    renderPage(featureBinding, {
      interactions: [],
      onRespond,
      threads: { "thread-meeting": meetingThread() },
    });

    expect(screen.getByText("正在生成会议纪要内容")).toBeVisible();
    expect(screen.queryByText("隐藏的会议要求")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(featureBinding.actions.stopJob).toHaveBeenCalledWith(
      current.meetingId,
      current.activeJob!.jobId,
    );
  });

  it("keeps the meeting and job visible when stop confirmation times out", () => {
    const current: MeetingDetailResource = {
      ...detail(),
      activeJob: meetingJob(),
      workflow: {
        ...detail().workflow,
        allowedActions: ["rename", "stopJob"],
        primary: "generatingMinutes",
      },
    };
    const featureBinding = binding(current);
    featureBinding.state.operationError = {
      name: "meeting-stop",
      failure: {
        status: 409,
        code: "meeting_stop_unconfirmed",
        message: "停止结果暂未确认，后台仍在处理中。",
        action: "等待后台状态更新后再试。",
        retryable: true,
        diagnostic: null,
      },
    };

    renderPage(featureBinding, {
      threads: { "thread-meeting": meetingThread() },
    });

    expect(screen.getByRole("region", { name: "会议基本信息" }))
      .toHaveTextContent("季度复盘");
    expect(screen.getByLabelText("会议生成过程")).toBeVisible();
    expect(screen.getByRole("alert"))
      .toHaveTextContent("停止结果暂未确认，后台仍在处理中。");
    expect(screen.queryByText("会议数据载入失败，请稍后重试。"))
      .not.toBeInTheDocument();
  });

  it("keeps formal files visible while a later Job is active", () => {
    const current = {
      ...detail(),
      activeJob: meetingJob({ state: "running" }),
      minuteVersions: [version()],
    };

    renderPage(binding(current), {
      threads: { "thread-meeting": meetingThread() },
    });

    expect(screen.getByLabelText("会议生成过程")).toHaveTextContent("会议纪要生成中");
    expect(screen.getByRole("region", { name: "会议文件" })).toBeVisible();
    expect(screen.getByRole("button", { name: "预览详细版会议纪要" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "生成其他版本" }))
      .not.toBeInTheDocument();
  });

  it("shows real FunASR progress during the high-quality transcript stage", () => {
    const current = {
      ...detail(),
      activeJob: meetingJob({ stage: "highQualityTranscript", turnIds: [] }),
    };
    renderPage(binding(current), {
      meetingTranscription: {
        elapsedMs: 1_000,
        errorCode: null,
        inputName: "recording.wav",
        progress: {
          completedSegments: 5,
          estimatedRemainingMs: 60_000,
          processedMs: 30_000,
          stage: "transcribing",
          totalMs: 60_000,
          totalSegments: 10,
        },
        recordingAvailable: false,
        segments: [],
        sessionId: "session-1",
        source: "audioUpload",
        state: "transcribing",
        transcriptPath: null,
      },
    });

    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    expect(screen.queryByText("正在生成会议纪要内容")).not.toBeInTheDocument();
  });

  it("reuses the generation form for only missing versions without replacing meeting context", () => {
    const current = {
      ...detail(),
      minuteVersions: [version()],
      sourcesFrozen: true,
    };
    renderPage(binding(current));

    fireEvent.click(screen.getByRole("button", { name: "生成其他版本" }));

    expect(screen.getByRole("searchbox", { name: "搜索会议" })).toBeVisible();
    expect(screen.getByRole("region", { name: "会议基本信息" })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "详细版" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("checkbox", { name: "精简版" })).toBeChecked();
    expect(screen.getByRole("button", { name: "返回文件列表" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "返回文件列表" }));
    expect(screen.getByRole("region", { name: "会议文件" })).toBeVisible();
  });

  it("reopens the shared source dialog before the first generation freezes sources", () => {
    renderPage(binding({ ...detail(), minuteVersions: [], sourcesFrozen: false }));

    fireEvent.click(screen.getByRole("button", { name: "编辑会议资料" }));

    expect(screen.getByRole("dialog", { name: "确认会议资料顺序" })).toBeVisible();
    expect(screen.getByRole("button", { name: "添加录音或逐字稿" })).toBeEnabled();
  });

  it("skips source grouping after one imported source is already confirmed", async () => {
    const featureBinding = binding(detail());
    const imported = {
      ...detail(),
      meetingId: "f".repeat(32),
      recordings: [],
      sources: [{
        byteSize: 10,
        mediaType: "transcript" as const,
        originalName: "notes.md",
        role: "segmentMaterial" as const,
        segmentId: "e".repeat(32),
        sortOrder: 0,
        sourceId: "d".repeat(32),
      }],
      transcript: null,
    };
    featureBinding.actions.import = vi.fn(async () => imported);
    pickMeetingAttachments.mockResolvedValueOnce([{
      entryKind: "file",
      kind: "file",
      name: "notes.md",
      path: "/safe/notes.md",
    }]);
    renderPage(featureBinding);

    fireEvent.click(screen.getByRole("button", { name: "导入会议" }));
    fireEvent.click(screen.getByRole("button", { name: "选择录音或逐字稿" }));
    await screen.findByText("notes.md");
    fireEvent.change(screen.getByLabelText("会议名称（选填）"), {
      target: { value: "单份逐字稿" },
    });
    fireEvent.click(within(screen.getByRole("dialog", { name: "导入会议" }))
      .getByRole("button", { name: "导入会议" }));

    await waitFor(() => expect(featureBinding.actions.import).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", { name: "确认会议资料顺序" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成会议纪要" })).toBeEnabled();
  });
});

const models = [{
  displayName: "DeepSeek V4 Pro",
  modelId: "deepseek/deepseek-v4-pro",
  modelProvider: "catalyst" as const,
  providerDisplayName: "DeepSeek",
  providerId: "deepseek",
}];

const idleTranscription = {
  elapsedMs: 0,
  errorCode: null,
  inputName: null,
  progress: null,
  recordingAvailable: false,
  segments: [],
  sessionId: null,
  source: null,
  state: "idle" as const,
  transcriptPath: null,
};

function renderPage(
  featureBinding: MeetingFeatureBinding,
  global: Partial<Parameters<typeof MeetingMinutesPage>[0]> = {},
) {
  return render(minutesPage(featureBinding, global));
}

function minutesPage(
  featureBinding: MeetingFeatureBinding,
  global: Partial<Parameters<typeof MeetingMinutesPage>[0]> = {},
) {
  return (
    <MeetingMinutesPage
      active
      binding={featureBinding}
      interactions={[]}
      meetingTranscription={idleTranscription}
      models={models}
      onModelChange={vi.fn()}
      onGoToLive={vi.fn()}
      onOpenProviderSettings={vi.fn()}
      onRespond={vi.fn()}
      selectedModelId="deepseek/deepseek-v4-pro"
      showReasoning
      threads={{}}
      {...global}
    />
  );
}

function binding(selected: MeetingDetailResource): MeetingFeatureBinding {
  const summary: MeetingSummaryResource = {
    activeJob: selected.activeJob
      ? {
          jobId: selected.activeJob.jobId,
          stage: selected.activeJob.stage,
          state: selected.activeJob.state,
        }
      : null,
    createdAtMs: selected.createdAtMs,
    endedAtMs: null,
    kind: selected.kind,
    lifecycle: selected.lifecycle,
    meetingId: selected.meetingId,
    recordingCount: selected.recordings.length,
    sourceCount: selected.sources.length,
    title: selected.title,
    updatedAtMs: selected.updatedAtMs,
    workflow: selected.workflow,
  };
  return {
    state: {
      ...initialMeetingState(),
      list: [summary],
      selected,
      selectedId: selected.meetingId,
    },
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
      select: vi.fn(),
      setQuery: vi.fn(),
      setTrash: vi.fn(async () => undefined),
      startLive: vi.fn(),
      stopJob: vi.fn(),
      stopLive: vi.fn(),
      trash: vi.fn(),
      visit: vi.fn(),
    },
  };
}

function operationFailure(code: string, rawMessage: string) {
  return {
    status: 503,
    code,
    message: "The meeting operation failed.",
    action: "Retry the meeting operation.",
    retryable: true,
    diagnostic: {
      source: "local-core" as const,
      rawCode: "MEETING_OPERATION_FAILED",
      rawMessage,
      rawAction: null,
    },
  };
}

function trashedDetail(seed: string, title: string): MeetingDetailResource {
  const selected = detail();
  return {
    ...selected,
    lifecycle: "trashed",
    meetingId: seed.repeat(32),
    title,
    workflow: {
      ...selected.workflow,
      allowedActions: ["restore", "delete"],
    },
  };
}

function trashBinding(selected: MeetingDetailResource): MeetingFeatureBinding {
  const featureBinding = binding(selected);
  featureBinding.state.trash = true;
  return featureBinding;
}

function detailWithJob(
  selected: MeetingDetailResource,
  seed: string,
  stage: NonNullable<MeetingDetailResource["activeJob"]>["stage"],
): MeetingDetailResource {
  return {
    ...selected,
    activeJob: {
      createdAtMs: 2,
      errorCode: null,
      jobId: seed.repeat(32),
      kind: "initialMinutes",
      modelId: "deepseek/deepseek-v4-pro",
      reasoningEffort: "xhigh",
      stage,
      state: "running",
      threadId: `thread-${seed}`,
      turnIds: [`turn-${seed}`],
      updatedAtMs: 2,
    },
  };
}

function detail(): MeetingDetailResource {
  return {
    activeJob: null,
    createdAtMs: Date.UTC(2026, 6, 25),
    kind: "imported",
    lifecycle: "active",
    meetingId: "a".repeat(32),
    minuteVersions: [],
    live: null,
    recordings: [
      file("1"),
      file("2"),
    ],
    segments: [{ segmentId: "3".repeat(32), sortOrder: 0, sourceIds: [] }],
    sources: Array.from({ length: 4 }, (_, index) => ({
      byteSize: 10,
      mediaType: index < 2 ? "audio" as const : "document" as const,
      originalName: `source-${index + 1}`,
      role: index < 2 ? "segmentMaterial" as const : "supplement" as const,
      segmentId: index < 2 ? "3".repeat(32) : null,
      sortOrder: index,
      sourceId: `${index + 4}`.repeat(32),
    })),
    sourcesConfirmed: true,
    sourcesFrozen: false,
    title: "季度复盘",
    transcript: {
      ...file("9"),
      kind: "transcript",
      name: "transcript.md",
      previewPath: "/safe/transcript.md",
      exportPath: "/safe/transcript.md",
    },
    updatedAtMs: Date.UTC(2026, 6, 25),
    workflow: {
      primary: "readyToGenerate",
      errorCode: null,
      allowedActions: ["rename", "editSources", "generateMinutes", "trash"],
      blocksNewLive: false,
    },
  };
}

function file(id: string) {
  return {
    byteSize: 10,
    createdAtMs: 1,
    exportPath: null,
    fileId: id.repeat(32),
    kind: "recording" as const,
    mimeType: "audio/wav",
    name: `${id}.wav`,
    previewPath: null,
  };
}

function version(): MinuteVersionResource {
  return {
    byteSize: 10,
    createdAtMs: 2,
    exportPath: "/trusted/minutes.docx",
    fileId: "b".repeat(32),
    kind: "minutes",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    minuteKind: "detailed",
    modifiedAtMs: 2,
    name: "minutes.docx",
    parentVersionId: null,
    previewPath: "/trusted/minutes.docx",
    versionId: "b".repeat(32),
  };
}

function meetingJob(
  overrides: Partial<NonNullable<MeetingDetailResource["activeJob"]>> = {},
): NonNullable<MeetingDetailResource["activeJob"]> {
  return {
    createdAtMs: 1,
    errorCode: null,
    jobId: "b".repeat(32),
    kind: "initialMinutes",
    modelId: "gpt-5.4",
    reasoningEffort: "high",
    stage: "minutes",
    state: "running",
    threadId: "thread-meeting",
    turnIds: ["turn-current"],
    updatedAtMs: 2,
    ...overrides,
  };
}

function meetingThread(): ThreadResource {
  return {
    cwd: "/meeting",
    ephemeral: true,
    id: "thread-meeting",
    modelProvider: "catalyst",
    name: null,
    preview: "",
    turns: [{
      id: "turn-current",
      items: [
        {
          id: "user-current",
          kind: "userMessage",
          state: "completed",
          text: "隐藏的会议要求",
        },
        {
          id: "agent-current",
          kind: "agentMessage",
          state: "streaming",
          text: "正在生成会议纪要内容",
        },
      ],
      state: "inProgress",
    }],
  };
}
