// Boundary: Renderer tests for project navigation behavior.

import { cleanup, fireEvent, render as testingRender, screen, waitFor, within } from "@testing-library/react";
import { resolve } from "node:path";
import type { ComponentProps, ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-error";
import { readCssEntry } from "../../test/read-css-entry";
import { THREAD_DRAG_TYPE } from "./groups/group-dnd";
import { NAVIGATION_DRAG_TYPE } from "./navigation-dnd";
import { PROJECT_COLLAPSE_SETTINGS_KEY } from "./project-collapse-settings";
import { ProjectNavigation } from "./ProjectNavigation";
import { RelativeTimeClockProvider } from "./RelativeTimeClock";

type ProjectNavigationProps = ComponentProps<typeof ProjectNavigation>;
const ACCOUNT_ID = "account-a";
const collapseStorageKey = `${PROJECT_COLLAPSE_SETTINGS_KEY}.account.${ACCOUNT_ID}`;
const groupStorageKey = `catalyst.group-tree.settings.v2.account.${ACCOUNT_ID}`;

function render(ui: ReactElement) {
  const result = testingRender(
    <RelativeTimeClockProvider>{ui}</RelativeTimeClockProvider>,
  );
  return {
    ...result,
    rerender: (nextUi: ReactElement) => result.rerender(
      <RelativeTimeClockProvider>{nextUi}</RelativeTimeClockProvider>,
    ),
  };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function navigationProps(
  overrides: Partial<ProjectNavigationProps> = {},
): ProjectNavigationProps {
  return {
    accountId: ACCOUNT_ID,
    activeThreadId: "thread-task",
    onArchiveGroup: vi.fn(),
    onCreateGroup: vi.fn(async (projectId, parentTaskId, title) => ({
      id: "created-group",
      projectId,
      parentTaskId,
      title,
      archivedAt: null,
      createdAt: 3,
      updatedAt: 3,
    })),
    onDeleteThread: vi.fn(),
    onMoveThread: vi.fn(),
    onNewThreadAt: vi.fn(),
    onArchiveProject: vi.fn(),
    onRemoveProject: vi.fn(),
    onRenameProject: vi.fn(),
    onShowProjectInFolder: vi.fn(),
    onRenameGroup: vi.fn(),
    onSelectThread: vi.fn(),
    placements: {
      "thread-task": {
        threadId: "thread-task",
        target: { type: "task", projectId: "project-1", taskId: "task-1" },
        revision: 2,
        updatedAt: 2,
      },
      "thread-temp": {
        threadId: "thread-temp",
        target: { type: "temporary" },
        revision: 0,
        updatedAt: 1,
      },
    },
    projectOrder: ["project-1"],
    projects: {
      "project-1": {
        id: "project-1",
        name: "Alpha",
        root: "D:/work/alpha",
        createdAt: 1,
        updatedAt: 2,
      },
    },
    tasksByProject: {
      "project-1": [
        {
          id: "task-root",
          projectId: "project-1",
          parentTaskId: null,
          title: "Planning",
          archivedAt: null,
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: "task-1",
          projectId: "project-1",
          parentTaskId: "task-root",
          title: "Research",
          archivedAt: null,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    },
    threadOrder: ["thread-task", "thread-temp"],
    threads: {
      "thread-task": {
        id: "thread-task",
        name: null,
        preview: "Task chat",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "D:/work/alpha",
        threadSource: "catalyst:quickstart:industry-report",
        turns: [],
      },
      "thread-temp": {
        id: "thread-temp",
        name: null,
        preview: "Loose chat",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "D:/work/alpha",
        turns: [],
      },
    },
    ...overrides,
  };
}

describe("ProjectNavigation", () => {
  it("owns the complete workspace navigation style vocabulary", () => {
    const shellCss = readCssEntry(resolve(process.cwd(), "src/features/shell/WorkbenchShell.css"));
    const ownerCss = readCssEntry(
      resolve(process.cwd(), "src/features/workspace/WorkspaceNavigation.css"),
    );

    for (const selector of [
      ".project-navigation",
      ".conversation-group-row",
      ".thread-row",
    ]) {
      expect(shellCss).toContain(selector);
      expect(ownerCss).toContain(selector);
    }
  });

  it("groups placed threads under project roots and excludes temporary conversations", () => {
    const select = vi.fn();
    render(<ProjectNavigation {...navigationProps({ onSelectThread: select })} />);

    const project = screen.getByRole("group", { name: "Alpha" });
    expect(within(project).getByText("Research")).toBeVisible();
    expect(within(project).getByRole("button", { name: "Task chat" })).toBeVisible();
    expect(within(project).getByRole("treeitem", { name: "Task chat" }))
      .toHaveAttribute("data-conversation-origin", "quickstart");
    expect(screen.queryByRole("button", { name: "Loose chat" })).not.toBeInTheDocument();
    fireEvent.click(within(project).getByRole("button", { name: "Task chat" }));
    expect(select).toHaveBeenCalledWith("thread-task");
  });

  it("collapses the whole project list from its title and each project independently", () => {
    const props = navigationProps();
    render(<ProjectNavigation {...props} />);

    const projectToggle = screen.getByRole("button", { name: "收起项目 Alpha" });
    const listToggle = screen.getByRole("button", { name: "收起项目列表" });
    expect(projectToggle.tagName).toBe("BUTTON");
    expect(screen.getByRole("heading", { name: "项目" })).toBeVisible();

    fireEvent.click(listToggle);
    expect(screen.getByRole("button", { name: "展开项目列表" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Alpha" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开项目列表" }));
    expect(screen.getByRole("group", { name: "Alpha" })).toBeVisible();

    const restoredProjectToggle = screen.getByRole("button", { name: "收起项目 Alpha" });
    fireEvent.click(restoredProjectToggle);
    expect(restoredProjectToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Research")).not.toBeInTheDocument();
    expect(props.onCreateGroup).not.toHaveBeenCalled();
    expect(props.onSelectThread).not.toHaveBeenCalled();
  });

  it("keeps project create and action controls separate from collapse", () => {
    const onNewThreadAt = vi.fn();
    const onOpenProject = vi.fn();
    render(<ProjectNavigation {...navigationProps({ onNewThreadAt, onOpenProject })} />);

    const projectToggle = screen.getByRole("button", { name: "收起项目 Alpha" });
    fireEvent.click(screen.getByRole("button", { name: "添加项目" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "已有文件夹" }));
    expect(onOpenProject).toHaveBeenCalledTimes(1);
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "在 Alpha 中新建对话" }));
    expect(onNewThreadAt).toHaveBeenCalledWith({
      type: "projectRoot",
      projectId: "project-1",
    });
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
  });

  it("creates a named empty project from the second add option", async () => {
    const onCreateEmptyProject = vi.fn(async () => undefined);
    render(<ProjectNavigation {...navigationProps({ onCreateEmptyProject })} />);

    fireEvent.click(screen.getByRole("button", { name: "添加项目" }));
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: "已有文件夹" })).toBeVisible();
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "新建空项目" }));
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "研究项目" } });
    fireEvent.click(screen.getByRole("button", { name: "创建空项目" }));

    await waitFor(() => expect(onCreateEmptyProject).toHaveBeenCalledWith("研究项目"));
  });

  it("marks unavailable project roots and offers relinking", () => {
    const onRelinkProject = vi.fn();
    render(<ProjectNavigation {...navigationProps({
      onRelinkProject,
      projectRootStatus: { "project-1": "unavailable" },
    })} />);

    expect(screen.getByText("路径不可用")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Alpha 的项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新定位文件夹" }));
    expect(onRelinkProject).toHaveBeenCalledWith(navigationProps().projects["project-1"]);
  });

  it("shows one complete root failure for the active project", () => {
    render(<ProjectNavigation {...navigationProps({
      projectRootFailures: {
        "project-1": {
          status: null,
          code: "project_root_denied",
          message: "Access to the project root was denied.",
          action: "Relink the project folder.",
          retryable: true,
          diagnostic: {
            source: "electron",
            rawCode: "EACCES",
            rawMessage: "the selected project folder denied traversal",
            rawAction: null,
          },
        },
      },
      projectRootStatus: { "project-1": "unavailable" },
    })} />);

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "project_root_denied");
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("the selected project folder denied traversal");
  });

  it("dismisses a project menu when clicking outside", async () => {
    render(<ProjectNavigation {...navigationProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Alpha 的项目操作" }));
    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "Alpha 项目操作" })).toBeVisible();
    });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "Alpha 项目操作" })).not.toBeInTheDocument();
  });

  it("opens the same project menu when right-clicking the project row", async () => {
    const props = navigationProps();
    render(<ProjectNavigation {...props} />);

    const projectToggle = screen.getByRole("button", { name: "收起项目 Alpha" });
    fireEvent.contextMenu(projectToggle);

    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "Alpha 项目操作" })).toBeVisible();
    });
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
    expect(props.onSelectThread).not.toHaveBeenCalled();
  });

  it("keeps the project rename dialog open with a retryable error", async () => {
    const onRenameProject = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "project_rename_conflict",
        message: "The project name could not be saved.",
        action: "Refresh the project and retry.",
        diagnostic: {
          source: "local-core",
          rawCode: "project_rename_conflict",
          rawMessage: "project revision 23 is stale",
          rawAction: null,
        },
      });
    });
    render(<ProjectNavigation {...navigationProps({ onRenameProject })} />);

    fireEvent.click(screen.getByRole("button", { name: "Alpha 的项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名项目" }));
    fireEvent.change(screen.getByRole("textbox", { name: "项目名称" }), {
      target: { value: "Renamed Alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "project_rename_conflict");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("project revision 23 is stale");
    expect(screen.getByRole("textbox", { name: "项目名称" })).toHaveValue("Renamed Alpha");
    expect(screen.getByRole("button", { name: "保存名称" })).toBeEnabled();
  });

  it("keeps the project remove dialog open with the exact Local API failure", async () => {
    const record = vi.fn(async () => true);
    vi.stubGlobal("catalystDesktop", { diagnostics: { record } });
    const onRemoveProject = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "project_remove_conflict",
        message: "The project could not be removed.",
        action: "Refresh the project and retry.",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "project_remove_conflict",
          rawMessage: "project revision 29 is stale",
          rawAction: null,
        },
      });
    });
    render(<ProjectNavigation {...navigationProps({ onRemoveProject })} />);

    fireEvent.click(screen.getByRole("button", { name: "Alpha 的项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移除项目" }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "project_remove_conflict");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("project revision 29 is stale");
    expect(screen.getByRole("button", { name: "确认移除" })).toBeEnabled();
    await waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({
      operation: "project.remove",
      code: "project_remove_conflict",
    })));
  });

  it("creates a top-level group from the visible project action", async () => {
    const onCreateGroup = vi.fn(async (projectId, parentTaskId, title) => ({
      id: "created-group",
      projectId,
      parentTaskId,
      title,
      archivedAt: null,
      createdAt: 3,
      updatedAt: 3,
    }));
    render(<ProjectNavigation {...navigationProps({ onCreateGroup })} />);

    fireEvent.click(screen.getByRole("button", { name: "在 Alpha 中新建分组" }));
    const groupName = screen.getByRole("textbox", { name: "分组名称" });
    expect(groupName).toHaveAttribute("data-catalyst-input");
    fireEvent.change(groupName, {
      target: { value: "New group" },
    });
    const color = screen.getByRole("radio", { name: "颜色 4" });
    expect(color).toHaveAttribute("data-catalyst-radio");
    fireEvent.click(color);
    fireEvent.click(screen.getByRole("button", { name: "创建分组" }));

    await vi.waitFor(() => expect(onCreateGroup).toHaveBeenCalledWith(
      "project-1",
      null,
      "New group",
    ));
    expect(localStorage.getItem(groupStorageKey)).toContain(
      '"created-group":3',
    );
  });

  it("provides the five project menu actions and performs them", async () => {
    const onArchiveProject = vi.fn();
    const onRemoveProject = vi.fn();
    const onRenameProject = vi.fn();
    const onShowProjectInFolder = vi.fn();
    render(<ProjectNavigation {...navigationProps({
      onArchiveProject,
      onRemoveProject,
      onRenameProject,
      onShowProjectInFolder,
    })} />);

    const openMenu = () => fireEvent.click(
      screen.getByRole("button", { name: "Alpha 的项目操作" }),
    );
    openMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "置顶项目",
      "在文件夹中显示",
      "重命名项目",
      "归档对话",
      "移除项目",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件夹中显示" }));
    await waitFor(() => {
      expect(onShowProjectInFolder).toHaveBeenCalledWith({
        id: "project-1",
        name: "Alpha",
        root: "D:/work/alpha",
        createdAt: 1,
        updatedAt: 2,
      });
    });

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名项目" }));
    fireEvent.change(screen.getByRole("textbox", { name: "项目名称" }), {
      target: { value: "Renamed Alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    expect(onRenameProject).toHaveBeenCalledWith("project-1", "Renamed Alpha");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "归档对话" }));
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
    expect(onArchiveProject).toHaveBeenCalledWith("project-1");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "移除项目" }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(onRemoveProject).toHaveBeenCalledWith("project-1");
  });

  it("persists pinned projects and orders them before unpinned projects", async () => {
    const props = navigationProps({
      projectOrder: ["project-1", "project-2"],
      projects: {
        "project-1": navigationProps().projects["project-1"],
        "project-2": {
          id: "project-2",
          name: "Beta",
          root: "D:/work/beta",
          createdAt: 1,
          updatedAt: 2,
        },
      },
      tasksByProject: { "project-1": [], "project-2": [] },
    });
    const first = render(<ProjectNavigation {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Beta 的项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶项目" }));
    expect(screen.getAllByRole("group", { name: /Alpha|Beta/ }).map((item) =>
      item.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
    first.unmount();

    render(<ProjectNavigation {...props} />);
    expect(screen.getAllByRole("group", { name: /Alpha|Beta/ }).map((item) =>
      item.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
    fireEvent.click(screen.getByRole("button", { name: "Beta 的项目操作" }));
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: "取消置顶" })).toBeVisible();
    });
  });

  it("reorders projects only within the project layer", () => {
    const onProjectOrderChange = vi.fn();
    render(<ProjectNavigation {...navigationProps({
      onProjectOrderChange,
      projectOrder: ["project-1", "project-2"],
      projects: {
        "project-1": navigationProps().projects["project-1"],
        "project-2": {
          id: "project-2",
          name: "Beta",
          root: "D:/work/beta",
          createdAt: 1,
          updatedAt: 2,
        },
      },
      tasksByProject: { "project-1": [], "project-2": [] },
    })} />);
    const transfer = {
      effectAllowed: "move",
      dropEffect: "move",
      getData: vi.fn((type: string) => type === NAVIGATION_DRAG_TYPE
        ? JSON.stringify({ kind: "project", id: "project-2" })
        : ""),
      setData: vi.fn(),
      types: [NAVIGATION_DRAG_TYPE],
    };

    fireEvent.dragOver(screen.getByRole("group", { name: "Alpha" }), {
      dataTransfer: transfer,
    });
    fireEvent.drop(screen.getByRole("group", { name: "Alpha" }), {
      dataTransfer: transfer,
    });

    expect(onProjectOrderChange).toHaveBeenCalledWith(["project-2", "project-1"]);
  });

  it("restores project collapse and falls back to expanded on corrupt storage", () => {
    const first = render(<ProjectNavigation {...navigationProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "收起项目 Alpha" }));
    first.unmount();

    const second = render(<ProjectNavigation {...navigationProps()} />);
    expect(screen.getByRole("button", { name: "展开项目 Alpha" }))
      .toHaveAttribute("aria-expanded", "false");
    second.unmount();

    localStorage.setItem(collapseStorageKey, '{"treeExpanded":"bad"}');
    render(<ProjectNavigation {...navigationProps()} />);
    expect(screen.getByRole("button", { name: "收起项目 Alpha" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Research")).toBeVisible();
  });

  it("removes stale Project ids only on the next user-triggered write", () => {
    const stored =
      '{"treeExpanded":true,"unassignedExpanded":true,"collapsedProjectIds":["ghost-project"]}';
    localStorage.setItem(collapseStorageKey, stored);
    render(<ProjectNavigation {...navigationProps()} />);
    expect(localStorage.getItem(collapseStorageKey)).toBe(stored);

    fireEvent.click(screen.getByRole("button", { name: "收起项目 Alpha" }));

    expect(localStorage.getItem(collapseStorageKey)).toBe(
      '{"treeExpanded":true,"unassignedExpanded":true,"collapsedProjectIds":["project-1"]}',
    );
  });

  it("keeps the collapsed project root as an ungrouped conversation drop target", () => {
    const onMoveThread = vi.fn();
    render(<ProjectNavigation {...navigationProps({ onMoveThread })} />);
    const projectToggle = screen.getByRole("button", { name: "收起项目 Alpha" });
    fireEvent.click(projectToggle);
    const dropTarget = projectToggle.closest(".project-tree-label");
    expect(dropTarget).not.toBeNull();
    const dataTransfer = {
      getData: vi.fn(() => "thread-task"),
      types: [THREAD_DRAG_TYPE],
    } as unknown as DataTransfer;

    expect(fireEvent.dragOver(dropTarget as Element, { dataTransfer })).toBe(false);
    fireEvent.drop(dropTarget as Element, { dataTransfer });

    expect(onMoveThread).toHaveBeenCalledWith("thread-task", {
      type: "projectRoot",
      projectId: "project-1",
    });
    expect(screen.getByRole("button", { name: "展开项目 Alpha" })).toBeVisible();
  });
});
