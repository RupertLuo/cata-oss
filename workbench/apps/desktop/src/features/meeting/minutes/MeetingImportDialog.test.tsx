import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-error";
import type { MeetingDetailResource } from "../../../local-backend/meeting";
import { MeetingImportDialog } from "./MeetingImportDialog";

afterEach(cleanup);

describe("MeetingImportDialog", () => {
  it("opens only one picker while the current selection is pending", async () => {
    let finishPick!: (files: Array<{ kind: "file"; name: string; path: string }>) => void;
    const onPick = vi.fn(() => new Promise<Array<{ kind: "file"; name: string; path: string }>>(
      (resolve) => { finishPick = resolve; },
    ));
    render(
      <MeetingImportDialog
        onCancel={vi.fn()}
        onImport={vi.fn()}
        onImported={vi.fn()}
        onPick={onPick}
      />,
    );
    const picker = screen.getByRole("button", { name: "选择录音或逐字稿" });
    fireEvent.click(picker);
    fireEvent.click(picker);

    expect(onPick).toHaveBeenCalledOnce();
    expect(picker).toBeDisabled();
    await act(async () => {
      finishPick([{ kind: "file", name: "meeting.wav", path: "/safe/meeting.wav" }]);
      await Promise.resolve();
    });
    expect(await screen.findByText("meeting.wav")).toBeVisible();
  });

  it("keeps the draft and shows the exact import diagnostic once", async () => {
    const onImport = vi.fn(async () => {
      throw new LocalApiError(422, {
        code: "meeting_source_invalid",
        message: "The recording could not be imported.",
        action: "Choose a readable recording and retry.",
        diagnostic: {
          source: "local-core",
          rawCode: "AUDIO_HEADER_INVALID",
          rawMessage: "wav header ended before fmt chunk",
          rawAction: null,
        },
      });
    });
    render(
      <MeetingImportDialog
        onCancel={vi.fn()}
        onImport={onImport}
        onImported={vi.fn()}
        onPick={vi.fn(async () => [{
          kind: "file" as const,
          name: "meeting.wav",
          path: "/safe/meeting.wav",
        }])}
      />,
    );
    fireEvent.change(screen.getByLabelText("会议名称（选填）"), {
      target: { value: "保留的标题" },
    });
    fireEvent.click(screen.getByRole("button", { name: "选择录音或逐字稿" }));
    await screen.findByText("meeting.wav");
    fireEvent.click(screen.getByRole("button", { name: "导入会议" }));

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveAttribute("data-error-code", "meeting_source_invalid"));
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("wav header ended before fmt chunk");
    expect(screen.getByLabelText("会议名称（选填）")).toHaveValue("保留的标题");
    expect(screen.getByText("meeting.wav")).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("offers one recording or transcript picker and ignores supplement-only files", async () => {
    const onImport = vi.fn(async () => detail());
    const onPick = vi.fn(async () => [
      { kind: "file" as const, name: "part-1.wav", path: "/safe/part-1.wav" },
      { kind: "file" as const, name: "notes.md", path: "/safe/notes.md" },
      { kind: "file" as const, name: "slides.pdf", path: "/safe/slides.pdf" },
      { kind: "file" as const, name: "video.mov", path: "/safe/video.mov" },
      {
        entryKind: "directory" as const,
        kind: "file" as const,
        name: "folder",
        path: "/safe/folder",
      },
    ]);
    render(
      <MeetingImportDialog
        onCancel={vi.fn()}
        onImport={onImport}
        onImported={vi.fn()}
        onPick={onPick}
      />,
    );

    expect(screen.getByRole("button", { name: "选择录音或逐字稿" })).toBeVisible();
    expect(screen.queryByText(/Office 文档|PDF|图片|补充资料/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择录音或逐字稿" }));
    expect(await screen.findByText("part-1.wav")).toBeVisible();
    expect(screen.getByText("notes.md")).toBeVisible();
    expect(screen.queryByText("slides.pdf")).not.toBeInTheDocument();
    expect(screen.queryByText("video.mov")).not.toBeInTheDocument();
    expect(screen.getByText("已忽略 3 个不支持的项目")).toBeVisible();

    fireEvent.change(screen.getByLabelText("会议名称（选填）"), {
      target: { value: "  季度复盘  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "导入会议" }));

    await waitFor(() => expect(onImport).toHaveBeenCalledWith({
      title: "季度复盘",
      sources: [
        { originalName: "part-1.wav", path: "/safe/part-1.wav" },
        { originalName: "notes.md", path: "/safe/notes.md" },
      ],
    }));
  });

  it("imports selected files without manufacturing a blank title", async () => {
    const onImport = vi.fn(async () => detail());
    render(
      <MeetingImportDialog
        onCancel={vi.fn()}
        onImport={onImport}
        onImported={vi.fn()}
        onPick={vi.fn(async () => [{
          kind: "file" as const,
          name: "recording.wav",
          path: "/safe/recording.wav",
        }])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "选择录音或逐字稿" }));
    await screen.findByText("recording.wav");

    const submit = screen.getByRole("button", { name: "导入会议" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(onImport).toHaveBeenCalledWith({
      sources: [{
        originalName: "recording.wav",
        path: "/safe/recording.wav",
      }],
    }));
  });
});

function detail(): MeetingDetailResource {
  return {
    activeJob: null,
    createdAtMs: 1,
    kind: "imported",
    lifecycle: "active",
    meetingId: "a".repeat(32),
    minuteVersions: [],
    live: null,
    recordings: [],
    segments: [],
    sources: [],
    sourcesConfirmed: false,
    sourcesFrozen: false,
    title: "季度复盘",
    transcript: null,
    updatedAtMs: 1,
    workflow: {
      primary: "needsSourceConfirmation",
      errorCode: null,
      blocksNewLive: false,
      allowedActions: ["rename", "confirmSources", "trash"],
    },
  };
}
