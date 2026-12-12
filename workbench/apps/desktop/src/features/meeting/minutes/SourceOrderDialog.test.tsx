import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-error";
import type {
  MeetingDetailResource,
  MeetingSourcesRequest,
} from "../../../local-backend/meeting";
import type { TurnAttachment } from "../../../local-backend/contracts";
import { SourceOrderDialog } from "./SourceOrderDialog";

afterEach(cleanup);

describe("SourceOrderDialog", () => {
  it("claims add-source ownership before the native picker resolves", async () => {
    let finishPick!: (files: TurnAttachment[]) => void;
    const onPick = vi.fn(() => new Promise<TurnAttachment[]>((resolve) => {
      finishPick = resolve;
    }));
    const onAddSources = vi.fn(async () => detail());
    render(
      <SourceOrderDialog
        detail={detail()}
        onAddSources={onAddSources}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onConfirmed={vi.fn()}
        onDetailChange={vi.fn()}
        onPick={onPick}
        onRemoveSource={vi.fn()}
      />,
    );
    const add = screen.getByRole("button", { name: "添加录音或逐字稿" });
    fireEvent.click(add);
    fireEvent.click(add);

    expect(onPick).toHaveBeenCalledOnce();
    expect(add).toBeDisabled();
    await act(async () => {
      finishPick([attachment("/safe/agenda.md", "agenda.md")]);
      await Promise.resolve();
    });
    await waitFor(() => expect(onAddSources).toHaveBeenCalledOnce());
  });

  it("shows the exact source-order diagnostic in the active dialog", async () => {
    const onConfirm = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "meeting_sources_changed",
        message: "The meeting sources changed before confirmation.",
        action: "Review the refreshed source order and retry.",
        diagnostic: {
          source: "local-core",
          rawCode: "SOURCE_REVISION_CONFLICT",
          rawMessage: "expected source revision 7, received 8",
          rawAction: null,
        },
      });
    });
    render(
      <SourceOrderDialog
        detail={detail()}
        onAddSources={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onConfirmed={vi.fn()}
        onDetailChange={vi.fn()}
        onRemoveSource={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "确认资料顺序" }));

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveAttribute("data-error-code", "meeting_sources_changed"));
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("expected source revision 7, received 8");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("groups and orders meeting segments without exposing source roles", async () => {
    const onConfirm = vi.fn(async () => detail());
    let id = 0;
    render(
      <SourceOrderDialog
        createSegmentId={() => (++id).toString(16).padStart(32, "0")}
        detail={detail()}
        onAddSources={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onConfirmed={vi.fn()}
        onDetailChange={vi.fn()}
        onRemoveSource={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("part-1.wav 用途")).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "补充资料" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("notes.vtt 所属会议段"), {
      target: { value: "00000000000000000000000000000001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "上移 会议第 2 段" }));
    fireEvent.click(screen.getByRole("button", { name: "确认资料顺序" }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({
      sources: [
        {
          mediaType: "audio",
          role: "segmentMaterial",
          segmentId: "00000000000000000000000000000001",
          sortOrder: 1,
          sourceId: "1".repeat(32),
        },
        {
          mediaType: "transcript",
          role: "segmentMaterial",
          segmentId: "00000000000000000000000000000001",
          sortOrder: 1,
          sourceId: "2".repeat(32),
        },
        {
          mediaType: "audio",
          role: "segmentMaterial",
          segmentId: "00000000000000000000000000000003",
          sortOrder: 0,
          sourceId: "3".repeat(32),
        },
        {
          mediaType: "document",
          role: "supplement",
          segmentId: null,
          sortOrder: 2,
          sourceId: "4".repeat(32),
        },
      ],
    }));
  });

  it("shows the Local Backend-owned live draft without allowing it into source assignments", async () => {
    const current = detail();
    current.sources.push(
      source("5", "现场逐字稿.md", "transcript", "liveDraftTranscript", 4),
    );
    const onConfirm = vi.fn(async (_request: MeetingSourcesRequest) => current);
    render(
      <SourceOrderDialog
        detail={current}
        onAddSources={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onConfirmed={vi.fn()}
        onDetailChange={vi.fn()}
        onRemoveSource={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "现场逐字稿" })).toBeVisible();
    expect(screen.queryByLabelText("现场逐字稿.md 用途")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确认资料顺序" }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls[0]?.[0].sources).not.toContainEqual(
      expect.objectContaining({ sourceId: "5".repeat(32) }),
    );
  });

  it("reuses the meeting picker to add sources and removes only the exact source", async () => {
    const current = detail();
    const added = {
      ...current,
      sources: [
        ...current.sources,
        source("6", "agenda.md", "transcript", "segmentMaterial", 4),
      ],
    };
    const removed = {
      ...added,
      sources: added.sources.filter((item) => item.sourceId !== "1".repeat(32)),
    };
    const onAddSources = vi.fn(async () => added);
    const onRemoveSource = vi.fn(async () => removed);
    const onDetailChange = vi.fn();
    render(
      <SourceOrderDialog
        detail={current}
        onAddSources={onAddSources}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onConfirmed={vi.fn()}
        onDetailChange={onDetailChange}
        onPick={vi.fn(async () => [
          attachment("/safe/agenda.md", "agenda.md"),
          attachment("/safe/archive.zip", "archive.zip"),
        ])}
        onRemoveSource={onRemoveSource}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加录音或逐字稿" }));
    await waitFor(() => expect(onAddSources).toHaveBeenCalledWith({
      sources: [{ originalName: "agenda.md", path: "/safe/agenda.md" }],
    }));
    expect(onDetailChange).toHaveBeenCalledWith(added);
    fireEvent.click(screen.getByRole("button", { name: "移除 part-1.wav（录音）" }));
    await waitFor(() => expect(onRemoveSource).toHaveBeenCalledWith("1".repeat(32)));
    expect(onDetailChange).toHaveBeenLastCalledWith(removed);
  });

  it("hides source mutations and disables ordering after sources freeze", () => {
    render(
      <SourceOrderDialog
        detail={{ ...detail(), sourcesFrozen: true }}
        onAddSources={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onConfirmed={vi.fn()}
        onDetailChange={vi.fn()}
        onRemoveSource={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "添加录音或逐字稿" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /移除 part-1/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText("part-1.wav 所属会议段")).toBeDisabled();
    expect(screen.getByRole("button", { name: "确认资料顺序" })).toBeDisabled();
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
    sources: [
      source("1", "part-1.wav", "audio", "segmentMaterial", 0),
      source("2", "notes.vtt", "transcript", "segmentMaterial", 1),
      source("3", "part-2.wav", "audio", "segmentMaterial", 2),
      source("4", "slides.pdf", "document", "supplement", 3),
    ],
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

function source(
  id: string,
  originalName: string,
  mediaType: "audio" | "transcript" | "document",
  role: "segmentMaterial" | "supplement" | "liveDraftTranscript",
  sortOrder: number,
) {
  return {
    byteSize: 10,
    mediaType,
    originalName,
    role,
    segmentId: null,
    sortOrder,
    sourceId: id.repeat(32),
  };
}

function attachment(path: string, name: string): TurnAttachment {
  return {
    entryKind: "file",
    kind: "file",
    name,
    path,
  };
}
