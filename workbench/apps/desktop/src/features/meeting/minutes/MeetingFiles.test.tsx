import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  MeetingDetailResource,
  MinuteVersionResource,
} from "../../../local-backend/meeting";
import { initialTransferStationState } from "../../../state/transfer-station/state";
import { LibraryProvider } from "../../library/LibraryContext";
import type { TransferStationBinding } from "../../transfer-station";
import { MeetingFiles } from "./MeetingFiles";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MeetingFiles", () => {
  it("downloads recordings without offering preview", () => {
    const onPreview = vi.fn();
    const onExport = vi.fn();
    render(
      <MeetingFiles
        meeting={detail()}
        onExport={onExport}
        onPreview={onPreview}
      />,
    );

    const recording = screen.getByRole("listitem", { name: "录音：part-1.wav" });
    expect(within(recording).getByText("原始录音")).toBeVisible();
    expect(within(recording).queryByRole("button", { name: /预览/ }))
      .not.toBeInTheDocument();
    fireEvent.click(within(recording).getByRole("button", {
      name: "下载录音：part-1.wav",
    }));
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recording" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "预览高质量逐字稿" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "transcript" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: "b".repeat(32) }),
      "b".repeat(32),
    );
  });

  it("labels M4A recordings as compressed while keeping them exportable without preview", () => {
    const onPreview = vi.fn();
    const onExport = vi.fn();
    render(
      <MeetingFiles
        meeting={{
          ...detail(),
          recordings: [{
            ...detail().recordings[0],
            exportPath: "/trusted/part-1.m4a",
            mimeType: "audio/mp4",
            name: "part-1.m4a",
          }],
        }}
        onExport={onExport}
        onPreview={onPreview}
      />,
    );

    const recording = screen.getByRole("listitem", { name: "录音：part-1.m4a" });
    expect(within(recording).getByText("压缩录音")).toBeVisible();
    expect(within(recording).queryByRole("button", { name: /预览/ }))
      .not.toBeInTheDocument();
    fireEvent.click(within(recording).getByRole("button", {
      name: "下载录音：part-1.m4a",
    }));
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({
        exportPath: "/trusted/part-1.m4a",
        kind: "recording",
        mimeType: "audio/mp4",
      }),
    );
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("marks only the damaged file unavailable and keeps valid history selectable", () => {
    const current = detail();
    render(
      <MeetingFiles
        meeting={{
          ...current,
          minuteVersions: current.minuteVersions.map((candidate) => (
            candidate.versionId === "b".repeat(32)
              ? { ...candidate, exportPath: null, previewPath: null }
              : candidate
          )),
        }}
        onExport={vi.fn()}
        onPreview={vi.fn()}
      />,
    );

    expect(screen.getByText("高质量逐字稿")).toBeVisible();
    expect(screen.getByText("文件不可用")).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "选择详细版版本" }));
    const option = screen.getAllByRole("option")[1];
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.click(option);
    expect(screen.getByRole("button", { name: "预览详细版会议纪要" })).toBeEnabled();
  });

  it("orders versions newest-first, defaults newest, and changes only after selection", () => {
    const onPreview = vi.fn();
    render(
      <MeetingFiles
        meeting={detail()}
        onExport={vi.fn()}
        onPreview={onPreview}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "选择详细版版本" }));
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("2026-07-25 10:00");
    expect(options[1]).toHaveTextContent("2026-07-24 10:00");
    fireEvent.pointerDown(options[1], { pointerType: "mouse" });
    fireEvent.click(options[1]);
    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: "a".repeat(32) }),
      "a".repeat(32),
    );
  });

  it("resets to newest when the meeting or latest version changes", async () => {
    const onPreview = vi.fn();
    const view = render(
      <MeetingFiles
        meeting={detail()}
        onExport={vi.fn()}
        onPreview={onPreview}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "选择详细版版本" }));
    const olderVersion = screen.getAllByRole("option")[1];
    fireEvent.pointerDown(olderVersion, { pointerType: "mouse" });
    fireEvent.click(olderVersion);

    view.rerender(
      <MeetingFiles
        meeting={{ ...detail(), meetingId: "e".repeat(32) }}
        onExport={vi.fn()}
        onPreview={onPreview}
      />,
    );
    await waitFor(() => expect(
      screen.getByRole("combobox", { name: "选择详细版版本" }),
    ).toHaveTextContent("2026-07-25 10:00"));
    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: "b".repeat(32) }),
      "b".repeat(32),
    );

    view.rerender(
      <MeetingFiles
        meeting={{
          ...detail(),
          meetingId: "e".repeat(32),
          minuteVersions: [
            ...detail().minuteVersions,
            version("c", new Date(2026, 6, 26, 10).getTime()),
          ],
        }}
        onExport={vi.fn()}
        onPreview={onPreview}
      />,
    );
    await waitFor(() => expect(
      screen.getByRole("combobox", { name: "选择详细版版本" }),
    ).toHaveTextContent("2026-07-26 10:00"));
    fireEvent.click(screen.getByRole("button", { name: "预览详细版会议纪要" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: "c".repeat(32) }),
      "c".repeat(32),
    );
  });

  it("offers missing minute generation until every logical kind exists", () => {
    const onGenerateMissing = vi.fn();
    const current = detail();
    const view = render(
      <MeetingFiles
        meeting={current}
        onExport={vi.fn()}
        onGenerateMissing={onGenerateMissing}
        onPreview={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成其他版本" }));
    expect(onGenerateMissing).toHaveBeenCalledOnce();

    view.rerender(
      <MeetingFiles
        meeting={{
          ...current,
          minuteVersions: [
            ...current.minuteVersions,
            { ...version("c", 3), minuteKind: "brief" },
            { ...version("d", 4), minuteKind: "redacted" },
          ],
        }}
        onExport={vi.fn()}
        onGenerateMissing={onGenerateMissing}
        onPreview={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "生成其他版本" }))
      .not.toBeInTheDocument();
  });

  it("offers only the actions that leave the meeting library untouched", async () => {
    vi.stubGlobal("catalystDesktop", { copyFileContent: vi.fn() });
    const saveLibrary = renderInLibrary(detail());

    fireEvent.contextMenu(screen.getByRole("listitem", { name: "详细版会议纪要" }));

    expect(await screen.findByRole("menuitem", { name: "复制文件内容" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "收藏" })).toBeVisible();
    for (const absent of ["打开方式…", "在文件夹中显示", "复制路径", "用默认程序打开"]) {
      expect(screen.queryByRole("menuitem", { name: absent })).not.toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("menuitem", { name: "加入 Readlist" }));
    await waitFor(() => expect(saveLibrary).toHaveBeenCalledWith(
      { kind: "file", absolutePath: "/trusted/b.docx" },
      false,
      "季度复盘 - 详细版会议纪要",
    ));
  });

  it("copies a recording through the desktop host and reports a failed copy", async () => {
    const copyFileContent = vi.fn(async () => ({
      status: "failed" as const,
      code: "file_copy_content_failed",
    }));
    vi.stubGlobal("catalystDesktop", { copyFileContent });
    renderInLibrary(detail());

    fireEvent.contextMenu(screen.getByRole("listitem", { name: "录音：part-1.wav" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制文件内容" }));

    await waitFor(() => expect(copyFileContent).toHaveBeenCalledWith("/trusted/part-1.wav"));
    expect(await screen.findByText(/文件内容未能复制/)).toBeVisible();
  });

  it("still names the meeting when a failed save is retried", async () => {
    const saveLibrary = vi.fn(async () => {});
    saveLibrary.mockRejectedValueOnce(new Error("library_unavailable"));
    renderInLibrary(detail(), saveLibrary);

    fireEvent.contextMenu(screen.getByRole("listitem", { name: "详细版会议纪要" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "收藏" }));

    fireEvent.click(await screen.findByRole("button", { name: "重试" }));

    await waitFor(() => expect(saveLibrary).toHaveBeenLastCalledWith(
      { kind: "file", absolutePath: "/trusted/b.docx" },
      true,
      "季度复盘 - 详细版会议纪要",
    ));
  });

  it("opens no menu for a meeting file the backend cannot serve", () => {
    const current = detail();
    renderInLibrary({
      ...current,
      minuteVersions: [],
      recordings: [],
      transcript: { ...current.transcript!, exportPath: null, previewPath: null },
    });

    fireEvent.contextMenu(screen.getByRole("listitem", { name: "高质量逐字稿" }));

    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
  });
});

function renderInLibrary(
  meeting: MeetingDetailResource,
  saveLibrary = vi.fn(async () => {}),
) {
  const binding: TransferStationBinding = {
    state: { ...initialTransferStationState(), loadStatus: "ready" },
    actions: {
      add: vi.fn(),
      remove: vi.fn(),
      clear: vi.fn(),
      dismissFailure: vi.fn(),
      retry: vi.fn(),
      resolve: vi.fn(),
      saveLibrary,
    },
  };
  render(
    <LibraryProvider binding={binding} onOpenLibrary={vi.fn()} renderFilePreview={() => null}>
      <MeetingFiles meeting={meeting} onExport={vi.fn()} onPreview={vi.fn()} />
    </LibraryProvider>,
  );
  return saveLibrary;
}

function detail(): MeetingDetailResource {
  return {
    activeJob: null,
    createdAtMs: 1,
    kind: "imported",
    lifecycle: "ended",
    meetingId: "f".repeat(32),
    minuteVersions: [
      version("a", new Date(2026, 6, 24, 10).getTime()),
      version("b", new Date(2026, 6, 25, 10).getTime()),
    ],
    live: null,
    recordings: [{
      byteSize: 10,
      createdAtMs: 1,
      exportPath: "/trusted/part-1.wav",
      fileId: "1".repeat(32),
      kind: "recording",
      mimeType: "audio/wav",
      name: "part-1.wav",
      previewPath: null,
    }],
    segments: [],
    sources: [],
    sourcesConfirmed: true,
    sourcesFrozen: true,
    title: "季度复盘",
    transcript: {
      byteSize: 10,
      createdAtMs: 2,
      exportPath: "/trusted/transcript.md",
      fileId: "transcript",
      kind: "transcript",
      mimeType: "text/markdown",
      name: "transcript.md",
      previewPath: "/trusted/transcript.md",
    },
    updatedAtMs: 2,
    workflow: {
      primary: "generated",
      errorCode: null,
      blocksNewLive: false,
      allowedActions: ["rename", "generateMinutes", "editMinutes", "trash"],
    },
  };
}

function version(id: string, modifiedAtMs: number): MinuteVersionResource {
  return {
    byteSize: 10,
    createdAtMs: modifiedAtMs,
    exportPath: `/trusted/${id}.docx`,
    fileId: id.repeat(32),
    kind: "minutes",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    minuteKind: "detailed",
    modifiedAtMs,
    name: "minutes.docx",
    parentVersionId: null,
    previewPath: `/trusted/${id}.docx`,
    versionId: id.repeat(32),
  };
}
