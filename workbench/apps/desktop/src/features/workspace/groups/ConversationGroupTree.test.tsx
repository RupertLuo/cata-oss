// Boundary: Renderer tests for project-local grouping and order preferences.
/**
 * 证明：分组树的投影、展开/排序偏好，以及分组行的重命名、配色与删除交互契约。
 * 类别：核心回归（Renderer component/UI）。
 * Fixture owner / 隔离：测试拥有手工 task/placement/thread 数据与 vi.fn 回调，
 *   afterEach cleanup 卸载 DOM，偏好只经 onPreferencesChange 注入，不写 localStorage。
 * 触发：ConversationGroupTree/ConversationGroupRow/ConversationGroupDialog、
 *   buildGroupTree 或分组偏好契约变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/workspace/groups/ConversationGroupTree.test.tsx
 * 不证明：真实几何与 CSS 动效时序（jsdom 无过渡）、Local Backend 的 task 改名落库，
 *   以及 ProjectNavigation 拥有的新建分组流程。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  PlacementResource,
  TaskResource,
  ThreadResource,
} from "../../../local-backend/contracts";
import { LocalApiError } from "../../../local-backend/local-api-error";
import type { ProjectGroupPreferences } from "./group-preferences";
import { ConversationGroupTree } from "./ConversationGroupTree";
import { NAVIGATION_DRAG_TYPE } from "../navigation-dnd";
import { RelativeTimeClockProvider } from "../RelativeTimeClock";
import { THREAD_DRAG_TYPE } from "./group-dnd";

const groups: TaskResource[] = [
  task("root", null, "Root"),
  task("child", "root", "Child"),
  task("other", null, "Other"),
];

const thread: ThreadResource = {
  id: "thread-1",
  name: null,
  preview: "Nested chat",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "D:/work/alpha",
  turns: [],
};

const placements: Record<string, PlacementResource> = {
  "thread-1": {
    threadId: "thread-1",
    target: { type: "task", projectId: "project-1", taskId: "child" },
    revision: 3,
    updatedAt: 3,
  },
};

const preferences: ProjectGroupPreferences = {
  collapsedGroupIds: [],
  colorSlotsByGroupId: { root: 0, child: 3, other: 6 },
};

function renderTree(overrides: Partial<React.ComponentProps<typeof ConversationGroupTree>> = {}) {
  return render(
    <RelativeTimeClockProvider>
      <ConversationGroupTree
        activeThreadId={null}
        onArchiveGroup={vi.fn()}
        onArchiveThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onForkThread={vi.fn()}
        onMoveThread={vi.fn()}
        onNewThread={vi.fn()}
        onPreferencesChange={vi.fn(() => true)}
        onRenameGroup={vi.fn()}
        onRenameThread={vi.fn()}
        onSelectThread={vi.fn()}
        placements={placements}
        preferences={preferences}
        projectId="project-1"
        tasks={groups}
        threadOrder={["thread-1"]}
        threads={{ "thread-1": thread }}
        {...overrides}
      />
    </RelativeTimeClockProvider>,
  );
}

afterEach(cleanup);

describe("ConversationGroupTree", () => {
  it("renders legacy nested tasks as colored top-level groups", () => {
    renderTree();

    for (const title of ["Root", "Child", "Other"]) {
      expect(screen.getByRole("treeitem", { name: new RegExp(title) })).toHaveAttribute(
        "aria-level",
        "1",
      );
    }
    expect(screen.getByRole("treeitem", { name: /Root/ })).toHaveAttribute(
      "data-group-color-slot",
      "0",
    );
    expect(screen.getByRole("treeitem", { name: /Child/ })).toHaveAttribute(
      "data-group-color-slot",
      "3",
    );
    expect(within(screen.getByRole("treeitem", { name: "Nested chat" }))
      .getByRole("button", { name: "Nested chat" })).toBeInTheDocument();
  });

  it("always renders 未分组 as a top-level target", () => {
    renderTree();
    const ungrouped = screen.getByRole("treeitem", { name: /未分组/ });
    expect(ungrouped).toHaveAttribute(
      "aria-level",
      "1",
    );
    expect(ungrouped).toHaveAttribute("data-group-kind", "ungrouped");
    expect(ungrouped.querySelector(".conversation-group-rail")).toBeInTheDocument();
    expect(within(ungrouped).getByRole("button", { name: "折叠未分组" }))
      .toBeInTheDocument();
  });

  it("collapses ungrouped conversations with ArrowLeft and keeps focus", () => {
    const onPreferencesChange = vi.fn(() => true);
    renderTree({
      onPreferencesChange,
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 4,
          updatedAt: 4,
        },
      },
    });
    const ungrouped = screen.getByRole("treeitem", { name: /未分组 1/ });
    expect(within(within(ungrouped).getByRole("treeitem", { name: "Nested chat" }))
      .getByRole("button", { name: "Nested chat" })).toBeInTheDocument();

    ungrouped.focus();
    fireEvent.keyDown(ungrouped, { key: "ArrowLeft" });

    expect(ungrouped).toHaveFocus();
    expect(onPreferencesChange).toHaveBeenCalledWith({
      collapsedGroupIds: ["__ungrouped__"],
      colorSlotsByGroupId: preferences.colorSlotsByGroupId,
    });
    expect(screen.queryByRole("treeitem", { name: "Nested chat" })).not.toBeInTheDocument();
  });

  it("offers only the four user-facing group actions", () => {
    renderTree();
    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "新建对话",
      "重命名",
      "更改颜色",
      "删除分组",
    ]);
    expect(screen.queryByText("新建子分组")).not.toBeInTheDocument();
    expect(screen.queryByText("移动分组")).not.toBeInTheDocument();
  });

  // The menu popup returns focus to its trigger when it unmounts, and it only
  // unmounts once its close animation has finished. A rename field mounted
  // before that point is blurred out of existence, so it must wait for the
  // menu to be gone.
  it("opens the rename field only after the group menu has fully closed", async () => {
    renderTree();
    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));

    const input = await screen.findByRole("textbox", { name: "编辑 Root 分组名称" });
    expect(screen.queryByRole("menu", { name: "Root 分组操作" })).not.toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  it("stops dragging the group while its name is being edited", async () => {
    renderTree();
    const group = screen.getByRole("treeitem", { name: /Root/ });
    expect(group).toHaveAttribute("draggable", "true");

    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    await screen.findByRole("textbox", { name: "编辑 Root 分组名称" });

    expect(group).toHaveAttribute("draggable", "false");
  });

  it("shows the exact group rename failure and keeps the draft editable", async () => {
    const onRenameGroup = vi.fn(async () => {
      throw groupFailure("group_revision_conflict", "group revision 9 is stale");
    });
    renderTree({ onRenameGroup });

    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = await screen.findByRole("textbox", { name: "编辑 Root 分组名称" });
    fireEvent.change(input, { target: { value: "Renamed Root" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "group_revision_conflict");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("group revision 9 is stale");
    expect(input).toHaveValue("Renamed Root");
  });

  it("supports keyboard navigation and returns focus when the group menu closes", async () => {
    renderTree();
    const action = screen.getByRole("button", { name: "Root 的分组操作" });
    fireEvent.click(action);
    const firstItem = screen.getByRole("menuitem", { name: "新建对话" });
    await waitFor(() => expect(firstItem).toHaveFocus());

    fireEvent.keyDown(firstItem, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "重命名" }), { key: "Escape" });

    expect(screen.queryByRole("menu", { name: "Root 分组操作" })).not.toBeInTheDocument();
    await waitFor(() => expect(action).toHaveFocus());
  });

  it("delegates viewport-aware menu placement to the shared positioner", () => {
    renderTree();
    const action = screen.getByRole("button", { name: "Other 的分组操作" });
    fireEvent.click(action);

    const menu = screen.getByRole("menu", { name: "Other 分组操作" });
    expect(menu).toHaveClass("bounded-menu");
    expect(menu.closest("[data-catalyst-menu-positioner]")).not.toBeNull();
  });

  it("changes a group color through the eight-slot submenu", async () => {
    const onPreferencesChange = vi.fn(() => true);
    renderTree({ onPreferencesChange });

    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "更改颜色" }));
    const swatches = await screen.findByRole("menu", { name: "Root 分组颜色" });
    fireEvent.click(within(swatches).getByRole("menuitemradio", { name: "颜色 4" }));

    expect(onPreferencesChange).toHaveBeenCalledWith({
      collapsedGroupIds: [],
      colorSlotsByGroupId: { root: 3, child: 3, other: 6 },
    });
    await waitFor(() => expect(screen.queryByRole("menu", { name: "Root 分组操作" }))
      .not.toBeInTheDocument());
  });

  it("keeps the color for this session and warns when local preferences cannot be saved", async () => {
    renderTree({ onPreferencesChange: vi.fn(() => false) });
    fireEvent.click(screen.getByRole("button", { name: "Root 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "更改颜色" }));
    const swatches = await screen.findByRole("menu", { name: "Root 分组颜色" });
    fireEvent.click(within(swatches).getByRole("menuitemradio", { name: "颜色 5" }));

    expect(screen.getByText("分组设置仅在本次使用，无法保存本地设置。"))
      .toBeVisible();
    expect(screen.getByRole("treeitem", { name: /Root/ }))
      .toHaveAttribute("data-group-color-slot", "4");
  });

  it("collapses one flat group and requests the updated preference", () => {
    const onPreferencesChange = vi.fn(() => true);
    renderTree({ onPreferencesChange });
    fireEvent.click(screen.getByRole("button", { name: "折叠分组 Child" }));
    expect(onPreferencesChange).toHaveBeenCalledWith({
      collapsedGroupIds: ["child"],
      colorSlotsByGroupId: preferences.colorSlotsByGroupId,
    });
    expect(screen.queryByRole("treeitem", { name: "Nested chat" })).not.toBeInTheDocument();
  });

  it("collapses with ArrowLeft and preserves focus on the group", () => {
    const onPreferencesChange = vi.fn(() => true);
    renderTree({ onPreferencesChange });
    const group = screen.getByRole("treeitem", { name: /Child/ });
    group.focus();
    fireEvent.keyDown(group, { key: "ArrowLeft" });

    expect(group).toHaveFocus();
    expect(onPreferencesChange).toHaveBeenCalledWith({
      collapsedGroupIds: ["child"],
      colorSlotsByGroupId: preferences.colorSlotsByGroupId,
    });
  });

  it("closes the color submenu and the delete dialog with Escape and restores the group action", async () => {
    renderTree();
    const action = screen.getByRole("button", { name: "Root 的分组操作" });
    fireEvent.click(action);
    const colors = screen.getByRole("menuitem", { name: "更改颜色" });
    fireEvent.click(colors);
    const swatches = await screen.findByRole("menu", { name: "Root 分组颜色" });
    // Escape backs out one level at a time: swatches, then the group menu.
    fireEvent.keyDown(swatches, { key: "Escape" });
    await waitFor(() => expect(colors).toHaveFocus());
    fireEvent.keyDown(colors, { key: "Escape" });
    await waitFor(() => expect(action).toHaveFocus());

    fireEvent.click(action);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除分组" }));
    fireEvent.keyDown(screen.getByRole("alertdialog", { name: "删除 Root" }), { key: "Escape" });
    await waitFor(() => expect(action).toHaveFocus());
  });

  it("keeps count and overflow controls visible beside a long truncated title", () => {
    const longTitle = "这是一个非常长而且必须在狭窄侧栏中截断的研究报告分组名称";
    renderTree({ placements: {}, tasks: [task("long", null, longTitle)], threadOrder: [] });
    const group = screen.getByRole("treeitem", { name: new RegExp(longTitle) });

    expect(group.querySelector(".conversation-group-title")).toHaveTextContent(longTitle);
    expect(group.querySelector(".conversation-group-count")).toHaveTextContent("0");
    expect(within(group).getByRole("button", { name: `${longTitle} 的分组操作` }))
      .toBeInTheDocument();
  });

  it("moves a conversation through the explicit target menu", () => {
    const onMoveThread = vi.fn();
    renderTree({ onMoveThread });
    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移动到 Other" }));
    expect(onMoveThread).toHaveBeenCalledWith("thread-1", {
      type: "task",
      projectId: "project-1",
      taskId: "other",
    });
  });

  it("moves a dragged conversation while group rows remain reorderable", () => {
    const onMoveThread = vi.fn();
    renderTree({ onMoveThread });
    const values = new Map<string, string>();
    const transfer = {
      getData: vi.fn((type: string) => values.get(type) ?? ""),
      setData: vi.fn((type: string, value: string) => values.set(type, value)),
      types: ["application/x-catalyst-conversation-thread"],
      effectAllowed: "move",
      dropEffect: "move",
    };
    values.set("application/x-catalyst-conversation-thread", "thread-1");

    const target = screen.getByRole("treeitem", { name: /Other/ });
    expect(target).toHaveAttribute("draggable", "true");
    fireEvent.dragOver(target, { dataTransfer: transfer });
    fireEvent.drop(target, { dataTransfer: transfer });

    expect(onMoveThread).toHaveBeenCalledWith("thread-1", {
      type: "task",
      projectId: "project-1",
      taskId: "other",
    });
  });

  it("sorts conversations by latest activity until their group is manually ordered", () => {
    const older = { ...thread, id: "older", preview: "Older", turns: [{
      id: "turn-older",
      state: "completed" as const,
      items: [],
      completedAt: 10,
    }] };
    const newer = { ...thread, id: "newer", preview: "Newer", turns: [{
      id: "turn-newer",
      state: "completed" as const,
      items: [],
      completedAt: 20,
    }] };
    const groupPlacements = {
      older: {
        threadId: "older",
        target: { type: "task" as const, projectId: "project-1", taskId: "root" },
        revision: 1,
        updatedAt: 1,
      },
      newer: {
        threadId: "newer",
        target: { type: "task" as const, projectId: "project-1", taskId: "root" },
        revision: 1,
        updatedAt: 1,
      },
    };
    const { rerender } = renderTree({
      placements: groupPlacements,
      tasks: [task("root", null, "Root")],
      threadOrder: ["older", "newer"],
      threads: { older, newer },
    });
    expect(
      screen.getByRole("treeitem", { name: "Newer" })
        .compareDocumentPosition(screen.getByRole("treeitem", { name: "Older" }))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    rerender(
      <RelativeTimeClockProvider>
        <ConversationGroupTree
          activeThreadId={null}
          onArchiveGroup={vi.fn()}
          onDeleteThread={vi.fn()}
          onMoveThread={vi.fn()}
          onNewThread={vi.fn()}
          onPreferencesChange={vi.fn(() => true)}
          onRenameGroup={vi.fn()}
          onSelectThread={vi.fn()}
          placements={groupPlacements}
          preferences={{
            ...preferences,
            threadOrderByGroupId: { root: ["older", "newer"] },
          }}
          projectId="project-1"
          tasks={[task("root", null, "Root")]}
          threadOrder={["older", "newer"]}
          threads={{ older, newer }}
        />
      </RelativeTimeClockProvider>,
    );
    expect(
      screen.getByRole("treeitem", { name: "Older" })
        .compareDocumentPosition(screen.getByRole("treeitem", { name: "Newer" }))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("stores a manual order when groups or conversations are reordered", () => {
    const onPreferencesChange = vi.fn(() => true);
    renderTree({ onPreferencesChange });
    const groupTransfer = dataTransfer(NAVIGATION_DRAG_TYPE, JSON.stringify({
      kind: "group",
      id: "other",
    }));
    fireEvent.dragStart(
      screen.getByRole("treeitem", { name: /Other/ })
        .querySelector(".conversation-group-row") as Element,
      { dataTransfer: groupTransfer },
    );
    expect(groupTransfer.setData).toHaveBeenCalledWith(
      NAVIGATION_DRAG_TYPE,
      JSON.stringify({ kind: "group", id: "other" }),
    );
    fireEvent.dragOver(screen.getByRole("treeitem", { name: /Root/ }), {
      dataTransfer: groupTransfer,
    });
    fireEvent.drop(screen.getByRole("treeitem", { name: /Root/ }), {
      dataTransfer: groupTransfer,
    });
    expect(onPreferencesChange).toHaveBeenLastCalledWith(expect.objectContaining({
      groupOrder: ["other", "root", "child", "__ungrouped__"],
    }));

    const second = { ...thread, id: "thread-2", preview: "Second" };
    const threadPreferences = {
      ...preferences,
      threadOrderByGroupId: { child: ["thread-1", "thread-2"] },
    };
    cleanup();
    const onThreadPreferencesChange = vi.fn(() => true);
    renderTree({
      onPreferencesChange: onThreadPreferencesChange,
      placements: {
        ...placements,
        "thread-2": {
          threadId: "thread-2",
          target: { type: "task", projectId: "project-1", taskId: "child" },
          revision: 1,
          updatedAt: 1,
        },
      },
      preferences: threadPreferences,
      threadOrder: ["thread-1", "thread-2"],
      threads: { "thread-1": thread, "thread-2": second },
    });
    const threadTransfer = dataTransfer(THREAD_DRAG_TYPE, "thread-2");
    fireEvent.dragOver(screen.getByRole("treeitem", { name: "Nested chat" }), {
      dataTransfer: threadTransfer,
    });
    fireEvent.drop(screen.getByRole("treeitem", { name: "Nested chat" }), {
      dataTransfer: threadTransfer,
    });
    expect(onThreadPreferencesChange).toHaveBeenLastCalledWith(expect.objectContaining({
      threadOrderByGroupId: { child: ["thread-2", "thread-1"] },
    }));
  });

  it("disables protected conversation movement and dragging", () => {
    renderTree({ protectedThreadIds: new Set(["thread-1"]) });
    const row = screen.getByRole("treeitem", { name: "Nested chat" });
    expect(within(row).getByRole("button", { name: "对话操作" })).toBeDisabled();
    expect(row).toHaveAttribute("draggable", "false");
  });

  it("moves conversations to the project root before deleting their group", async () => {
    const onMoveThread = vi.fn(async () => undefined);
    const onArchiveGroup = vi.fn(async () => undefined);
    renderTree({ onArchiveGroup, onMoveThread });

    fireEvent.click(screen.getByRole("button", { name: "Child 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除分组" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除分组" }));

    await vi.waitFor(() => expect(onArchiveGroup).toHaveBeenCalledWith(
      "child",
      "reparentChildren",
    ));
    expect(onMoveThread).toHaveBeenCalledWith("thread-1", {
      type: "projectRoot",
      projectId: "project-1",
    });
  });

  it("keeps the delete dialog open and reports partial movement failures", async () => {
    const onArchiveGroup = vi.fn();
    renderTree({
      onArchiveGroup,
      onMoveThread: vi.fn(async () => {
        throw new Error("move failed");
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Child 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除分组" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除分组" }));

    expect(await screen.findByText("已移出 0 条，1 条失败。请重试。"))
      .toBeVisible();
    expect(onArchiveGroup).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "删除 Child" })).toBeVisible();
  });

  it("shows the exact archive failure after conversations were moved", async () => {
    renderTree({
      onArchiveGroup: vi.fn(async () => {
        throw groupFailure("group_archive_conflict", "archive revision 11 is stale");
      }),
      onMoveThread: vi.fn(async () => undefined),
    });

    fireEvent.click(screen.getByRole("button", { name: "Child 的分组操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除分组" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除分组" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "group_archive_conflict");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("archive revision 11 is stale");
  });
});

function groupFailure(code: string, rawMessage: string): LocalApiError {
  return new LocalApiError(409, {
    code,
    message: "The conversation group could not be changed.",
    action: "Refresh the workspace and retry.",
    diagnostic: {
      source: "local-core",
      rawCode: code,
      rawMessage,
      rawAction: null,
    },
  });
}

function task(id: string, parentTaskId: string | null, title: string): TaskResource {
  return {
    id,
    projectId: "project-1",
    parentTaskId,
    title,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function dataTransfer(type: string, value: string) {
  return {
    effectAllowed: "move",
    dropEffect: "move",
    getData: vi.fn((requested: string) => requested === type ? value : ""),
    setData: vi.fn(),
    types: [type],
  };
}
