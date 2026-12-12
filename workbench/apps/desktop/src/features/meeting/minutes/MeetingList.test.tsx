// Core regression: meeting list actions, keyboard focus and dismiss behavior.
// Fixture owner/isolation: this file owns DOM/mock actions; the dismissal case restores its local fake clock.
// Trigger: changes to meeting list interactions or menu lifecycle.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/meeting/minutes/MeetingList.test.tsx
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-error";
import type { MeetingSummaryResource } from "../../../local-backend/meeting";
import { MeetingList } from "./MeetingList";

afterEach(cleanup);

function meeting(
  meetingId: string,
  title: string,
  hour: number,
  minute: number,
  overrides: Partial<MeetingSummaryResource> = {},
): MeetingSummaryResource {
  return {
    activeJob: null,
    createdAtMs: new Date(2026, 6, 26, hour, minute).getTime(),
    endedAtMs: null,
    kind: "imported",
    lifecycle: "active",
    meetingId,
    recordingCount: 0,
    sourceCount: 1,
    title,
    updatedAtMs: new Date(2026, 6, 26, hour, minute).getTime(),
    workflow: {
      primary: "readyToGenerate",
      errorCode: null,
      allowedActions: ["rename", "editSources", "generateMinutes", "trash"],
      blocksNewLive: false,
    },
    ...overrides,
  };
}

function renderList(input: {
  meetings?: MeetingSummaryResource[];
  onMoveToTrash?: (meetingId: string) => Promise<unknown>;
  onRename?: (meetingId: string, title: string) => Promise<unknown>;
} = {}) {
  const onMoveToTrash = input.onMoveToTrash ?? vi.fn(async () => undefined);
  const onRename = input.onRename ?? vi.fn(async () => undefined);
  render(
    <MeetingList
      loading={false}
      meetings={input.meetings ?? [
        meeting("meeting-1", "上午会议", 11, 23),
        meeting("meeting-2", "下午会议", 18, 2),
      ]}
      onImport={vi.fn()}
      onMoveToTrash={onMoveToTrash}
      onQueryChange={vi.fn()}
      onRename={onRename}
      onSelect={vi.fn()}
      onTrash={vi.fn()}
      query=""
      selectedId={null}
    />,
  );
  return { onMoveToTrash, onRename };
}

describe("MeetingList", () => {
  it("shows local date and time so meetings on one day remain distinguishable", () => {
    renderList();

    expect(screen.getByText("7/26 11:23")).toBeVisible();
    expect(screen.getByText("7/26 18:02")).toBeVisible();
  });

  it("opens the native two-action menu on right-click and commits inline rename", async () => {
    const { onRename } = renderList();

    fireEvent.contextMenu(screen.getByRole("button", { name: /上午会议/ }));
    const menu = screen.getByRole("menu", { name: "上午会议 会议操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "重命名",
      "归档",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名" }));
    const dialog = await screen.findByRole("dialog", { name: "重命名 上午会议" });
    const input = within(dialog).getByRole("textbox", { name: "会议名称" });
    fireEvent.change(input, { target: { value: "新会议名称" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(onRename).toHaveBeenCalledWith("meeting-1", "新会议名称"));
    expect(screen.getByText("7/26 11:23")).toBeVisible();
  });

  it("keeps a failed rename draft editable for retry", async () => {
    renderList({
      onRename: vi.fn(async () => {
        throw new LocalApiError(409, {
          code: "meeting_title_conflict",
          message: "The meeting title could not be changed.",
          action: "Refresh the meeting and retry.",
          diagnostic: {
            source: "local-core",
            rawCode: "TITLE_REVISION_CONFLICT",
            rawMessage: "meeting revision advanced before rename",
            rawAction: null,
          },
        });
      }),
    });

    fireEvent.contextMenu(screen.getByRole("button", { name: /上午会议/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const dialog = await screen.findByRole("dialog", { name: "重命名 上午会议" });
    const input = within(dialog).getByRole("textbox", { name: "会议名称" });
    fireEvent.change(input, { target: { value: "仍需重试" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "meeting_title_conflict",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("meeting revision advanced before rename");
    expect(screen.getByRole("textbox", { name: "会议名称" })).toHaveValue("仍需重试");
  });

  it("archives a normal meeting and blocks rows with active work", async () => {
    const active = meeting("meeting-live", "录制中", 19, 10, {
      kind: "offlineLive",
      lifecycle: "active",
      workflow: {
        primary: "recording",
        errorCode: null,
        allowedActions: ["rename", "pauseLive", "stopLive"],
        blocksNewLive: true,
      },
    });
    const { onMoveToTrash } = renderList({
      meetings: [meeting("meeting-1", "普通会议", 11, 23), active],
    });

    fireEvent.contextMenu(screen.getByRole("button", { name: /普通会议/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(onMoveToTrash).toHaveBeenCalledWith("meeting-1");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    fireEvent.contextMenu(screen.getByRole("button", { name: /录制中/ }));
    expect(screen.getByRole("menuitem", { name: "归档" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(await screen.findByText("请先停止当前工作")).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(onMoveToTrash).toHaveBeenCalledTimes(1);
  });

  it("confirms before archiving a meeting with resumable work", async () => {
    const resumable = meeting("meeting-stopped", "已停止会议", 20, 15, {
      activeJob: {
        jobId: "a".repeat(32),
        stage: "minutes",
        state: "stopped",
      },
      workflow: {
        primary: "generationStopped",
        errorCode: null,
        allowedActions: ["rename", "continueJob", "abandonJob", "trash"],
        blocksNewLive: false,
      },
    });
    const { onMoveToTrash } = renderList({ meetings: [resumable] });

    fireEvent.contextMenu(screen.getByRole("button", { name: /已停止会议/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));

    expect(screen.getByRole("alertdialog", { name: "归档" })).toHaveTextContent(
      "归档将放弃未完成的工作，会议资料仍可从已归档中恢复。",
    );
    expect(onMoveToTrash).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
    await waitFor(() => {
      expect(onMoveToTrash).toHaveBeenCalledWith("meeting-stopped");
    });
  });

  it("enables row actions only when the workflow allows them", () => {
    renderList({
      meetings: [meeting("meeting-locked", "不可操作会议", 20, 15, {
        workflow: {
          primary: "saving",
          errorCode: null,
          allowedActions: [],
          blocksNewLive: false,
        },
      })],
    });

    fireEvent.contextMenu(screen.getByRole("button", { name: /不可操作会议/ }));
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "归档" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("follows Main keyboard focus and outside-dismiss behavior", async () => {
    renderList();
    const row = screen.getByRole("button", { name: /上午会议/ });

    fireEvent.contextMenu(row);
    const rename = screen.getByRole("menuitem", { name: "重命名" });
    const menu = screen.getByRole("menu");
    await waitFor(() => expect(menu).toHaveFocus());
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "归档" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await waitFor(() => expect(row).toHaveFocus());

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.contextMenu(row);
      await act(() => vi.advanceTimersByTimeAsync(550));
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
