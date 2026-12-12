// Boundary: Renderer tests for conversation-thread navigation actions.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";

import type { ThreadResource } from "../../../local-backend/contracts";
import { LocalApiError } from "../../../local-backend/local-api-error";
import { ActionConfirmationProvider } from "../../settings/action-confirmation-preference";
import { RelativeTimeClockProvider } from "../RelativeTimeClock";
import {
  ConversationThreadRow,
  type ConversationGroupCallbacks,
} from "./ConversationGroupRow";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const thread: ThreadResource = {
  id: "thread-1",
  name: "研究报告",
  preview: "旧预览",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "D:/work",
  turns: [{ id: "turn-1", state: "completed", items: [] }],
};

function callbacks(overrides: Partial<ConversationGroupCallbacks> = {}): ConversationGroupCallbacks {
  return {
    isThreadProtected: vi.fn(() => false),
    onArchiveGroup: vi.fn(),
    onArchiveThread: vi.fn(),
    onDeleteThread: vi.fn(),
    onForkThread: vi.fn(),
    onMoveThread: vi.fn(),
    onRenameGroup: vi.fn(),
    onRenameThread: vi.fn(),
    onRollbackLastTurn: vi.fn(),
    onSelectThread: vi.fn(),
    onSetThreadPinned: vi.fn(),
    onUnarchiveThread: vi.fn(),
    ...overrides,
  };
}

function renderRow(input: {
  archived?: boolean;
  pinned?: boolean;
  thread?: ThreadResource;
  callbacks?: ConversationGroupCallbacks;
} = {}) {
  const cb = input.callbacks ?? callbacks();
  render(
    <ActionConfirmationProvider>
      <RelativeTimeClockProvider>
        <ConversationThreadRow
          active={false}
          allGroups={[]}
          archived={input.archived ?? false}
          callbacks={cb}
          level={1}
          pinned={input.pinned ?? false}
          thread={input.thread ?? thread}
        />
      </RelativeTimeClockProvider>
    </ActionConfirmationProvider>,
  );
  return cb;
}

describe("ConversationThreadRow", () => {
  it("uses native name and exposes rename and pin actions", async () => {
    const cb = renderRow();
    fireEvent.click(screen.getByRole("button", { name: "置顶对话" }));
    expect(screen.getByRole("alertdialog", { name: "置顶 研究报告" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认置顶" }));
    expect(cb.onSetThreadPinned).toHaveBeenCalledWith("thread-1", true);

    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    const menu = screen.getByRole("menu", { name: "研究报告 对话操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "重命名",
      "置顶",
      "创建副本",
      "归档",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名" }));
    expect(await screen.findByRole("dialog", { name: "重命名 研究报告" })).toBeVisible();
    const input = await screen.findByRole("textbox", { name: "对话名称" });
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.change(input, { target: { value: "新版报告" } });
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(cb.onRenameThread).toHaveBeenCalledWith("thread-1", "新版报告");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "重命名 研究报告" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "对话操作" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    fireEvent.click(screen.getByRole("button", { name: "确认置顶" }));
    expect(cb.onSetThreadPinned).toHaveBeenCalledWith("thread-1", true);
  });

  it("shows pinned state and confirms archive from the row shortcuts", async () => {
    const cb = renderRow({ pinned: true });
    const pin = screen.getByRole("button", { name: "取消置顶" });
    expect(pin).toHaveAttribute("aria-pressed", "true");
    expect(pin).toHaveClass("is-active");

    fireEvent.click(pin);
    const dialog = screen.getByRole("alertdialog", { name: "取消置顶 研究报告" });
    expect(dialog).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消置顶" }));
    expect(cb.onSetThreadPinned).toHaveBeenCalledWith("thread-1", false);

    fireEvent.click(screen.getByRole("button", { name: "归档对话" }));
    expect(screen.getByText(/之后仍可恢复/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
    await waitFor(() => expect(cb.onArchiveThread).toHaveBeenCalledWith("thread-1"));
  });

  it("dismisses hover previews before opening an action dialog or menu", async () => {
    vi.useFakeTimers();
    try {
      renderRow();
      const row = screen.getByRole("treeitem", { name: "研究报告" });
      fireEvent.mouseEnter(row);
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(screen.getByRole("tooltip")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "置顶对话" }));
      expect(screen.getByRole("alertdialog", { name: "置顶 研究报告" })).toBeVisible();
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      fireEvent.mouseEnter(row);
      fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(screen.getByRole("menu", { name: "研究报告 对话操作" })).toBeVisible();
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed thread rename editable for retry", async () => {
    const onRenameThread = vi.fn(async () => {
      throw renameFailure("thread_rename_conflict", "thread revision 17 is stale");
    });
    renderRow({ callbacks: callbacks({ onRenameThread }) });
    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = await screen.findByRole("textbox", { name: "对话名称" });
    fireEvent.change(input, { target: { value: "新版报告" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "thread_rename_conflict");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("thread revision 17 is stale");
    expect(screen.getByRole("textbox", { name: "对话名称" })).toHaveValue("新版报告");
    await waitFor(() => expect(onRenameThread).toHaveBeenCalledTimes(1));
  });

  it("moves focus through the menu and restores the trigger on Escape", async () => {
    renderRow();
    const trigger = screen.getByRole("button", { name: "对话操作" });
    fireEvent.click(trigger);
    const rename = screen.getByRole("menuitem", { name: "重命名" });
    await waitFor(() => expect(rename).toHaveFocus());

    fireEvent.keyDown(rename, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "置顶" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "归档" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: "ArrowUp" });
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: "归档" })).toHaveFocus();
    });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("marks a working thread with the activity dots and drops them when it settles", () => {
    const working: ThreadResource = {
      ...thread,
      turns: [
        { id: "turn-1", state: "completed", items: [], completedAt: 1 },
        { id: "turn-2", state: "inProgress", items: [] },
      ],
    };
    renderRow({
      callbacks: callbacks({ isThreadUnread: () => true }),
      thread: working,
    });
    expect(screen.getByLabelText("正在进行")).toBeInTheDocument();
    // Live work wins over the unread dot rather than crowding beside it.
    expect(screen.queryByLabelText("已完成，尚未查看")).not.toBeInTheDocument();

    cleanup();
    renderRow({ callbacks: callbacks({ isThreadUnread: () => true }) });
    expect(screen.queryByLabelText("正在进行")).not.toBeInTheDocument();
    expect(screen.getByLabelText("已完成，尚未查看")).toBeInTheDocument();
  });

  it("dismisses the thread menu when the user clicks elsewhere", async () => {
    renderRow();
    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the same thread menu on right-click without selecting the thread", async () => {
    const cb = renderRow();

    fireEvent.contextMenu(screen.getByRole("button", { name: "研究报告" }));

    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "研究报告 对话操作" })).toBeVisible();
    });
    expect(cb.onSelectThread).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "对话操作" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("forks immediately and confirms archive", async () => {
    const cb = renderRow();
    const trigger = screen.getByRole("button", { name: "对话操作" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "创建副本" }));
    expect(cb.onForkThread).toHaveBeenCalledWith("thread-1");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
    await waitFor(() => expect(cb.onArchiveThread).toHaveBeenCalledWith("thread-1"));
  });

  it("can stop asking after one confirmation and then executes actions directly", () => {
    const cb = renderRow();
    fireEvent.click(screen.getByRole("button", { name: "置顶对话" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /以后不再询问/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认置顶" }));
    expect(cb.onSetThreadPinned).toHaveBeenCalledWith("thread-1", true);

    fireEvent.click(screen.getByRole("button", { name: "归档对话" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(cb.onArchiveThread).toHaveBeenCalledWith("thread-1");
  });

  it("releases the archive dialog before removing its row and keeps later archive buttons live", async () => {
    const archived = vi.fn();
    function Rows() {
      const [visible, setVisible] = useState(["thread-1", "thread-2"]);
      const cb = callbacks({
        onArchiveThread: (threadId) => {
          archived(threadId);
          setVisible((current) => current.filter((id) => id !== threadId));
        },
      });
      return <ActionConfirmationProvider><RelativeTimeClockProvider>
        {visible.map((id, index) => <ConversationThreadRow
          active={false}
          allGroups={[]}
          archived={false}
          callbacks={cb}
          key={id}
          level={1}
          pinned={false}
          thread={{ ...thread, id, name: `报告 ${index + 1}` }}
        />)}
      </RelativeTimeClockProvider></ActionConfirmationProvider>;
    }
    render(<Rows />);

    fireEvent.click(screen.getAllByRole("button", { name: "归档对话" })[0]);
    fireEvent.click(screen.getByRole("checkbox", { name: /以后不再询问/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));

    expect(archived).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(archived).toHaveBeenCalledWith("thread-1"));
    expect(document.querySelector("[data-base-ui-inert]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "归档对话" }));
    expect(archived).toHaveBeenCalledTimes(2);
    expect(archived).toHaveBeenLastCalledWith("thread-2");
  });

  it("keeps rollback hidden while the capability is closed and exposes archived actions directly", () => {
    renderRow();
    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    expect(
      screen.queryByRole("menuitem", { name: "回滚上一轮" }),
    ).not.toBeInTheDocument();

    cleanup();
    const cb = renderRow({ archived: true });
    expect(screen.queryByRole("button", { name: "研究报告" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: "研究报告" }));
    expect(cb.onSelectThread).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "对话操作" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(cb.onUnarchiveThread).toHaveBeenCalledWith("thread-1");

    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    expect(screen.getByRole("alertdialog", { name: "永久删除“研究报告”？" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(cb.onDeleteThread).not.toHaveBeenCalled();
  });
});

function renameFailure(code: string, rawMessage: string): LocalApiError {
  return new LocalApiError(409, {
    code,
    message: "The conversation name could not be saved.",
    action: "Refresh the conversation and retry.",
    diagnostic: {
      source: "local-core",
      rawCode: code,
      rawMessage,
      rawAction: null,
    },
  });
}
