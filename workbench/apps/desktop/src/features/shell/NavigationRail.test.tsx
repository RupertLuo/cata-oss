// Boundary: Renderer tests for shell navigation behavior.

import {
  act,
  cleanup,
  fireEvent,
  render as testingRender,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { resolve } from "node:path";
import type { ComponentProps, ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readCssEntry } from "../../test/read-css-entry";
import { THREAD_DRAG_TYPE } from "../workspace/groups/group-dnd";
import { NAVIGATION_DRAG_TYPE } from "../workspace/navigation-dnd";
import { NAVIGATION_ORDER_SETTINGS_KEY } from "../workspace/navigation-order";
import { RelativeTimeClockProvider } from "../workspace/RelativeTimeClock";
import { NavigationRail } from "./NavigationRail";
import { NavigationRailAccountFooter } from "./NavigationRailAccountFooter";
import { NavigationRailPrimarySections } from "./NavigationRailPrimarySections";
import { useNavigationOrder } from "./useNavigationOrder";

const ACCOUNT_ID = "account-a";
const navigationStorageKey = `${NAVIGATION_ORDER_SETTINGS_KEY}.account.${ACCOUNT_ID}`;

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
});

describe("NavigationRail", () => {
  it("owns its rail styles while remaining reachable from the shell manifest", () => {
    const shellCss = readCssEntry(resolve(process.cwd(), "src/features/shell/WorkbenchShell.css"));
    const ownerCss = readCssEntry(
      resolve(process.cwd(), "src/features/shell/NavigationRail.css"),
    );

    expect(shellCss).toContain(".navigation-rail");
    expect(ownerCss).toContain(".navigation-rail");
  });

  it("keeps the canonical feature order above 项目", () => {
    const openPptPro = vi.fn();
    const selectThread = vi.fn();
    render(
      <NavigationRail
        account={{ authenticated: true, access: "active", accountId: ACCOUNT_ID, capabilities: [] }}
        activeThreadId={null}
        onDeleteThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={vi.fn()}
        onOpenPptPro={openPptPro}
        onSelectThread={selectThread}
        onToggleCollapsed={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={["ppt-thread", "ordinary-thread"]}
        threads={{
          "ppt-thread": {
            id: "ppt-thread",
            name: "投委会汇报",
            preview: "投委会汇报",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "/workspace",
            threadSource: "catalyst:ppt-pro",
            turns: [],
          },
          "ordinary-thread": {
            id: "ordinary-thread",
            name: "普通任务",
            preview: "普通任务",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "/workspace",
            turns: [],
          },
        }}
      />,
    );

    const pptPro = screen.getByRole("button", { name: "打开PPT Pro" });
    const quickStart = screen.getByRole("button", { name: "打开快速启动" });
    const integrations = screen.getByRole("button", { name: "技能库" });
    expect(screen.queryByRole("button", { name: "资料库" })).not.toBeInTheDocument();
    const todos = screen.getByRole("button", { name: "待办" });
    const projectsHeading = screen.getByRole("heading", { name: "项目" });
    // Canonical feature order keeps newly introduced sections in a stable position.
    expect(pptPro.closest(".rail-conversation-scroll")).not.toBeNull();
    expect(quickStart.compareDocumentPosition(integrations) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(integrations.compareDocumentPosition(pptPro) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(pptPro.compareDocumentPosition(todos) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(todos.compareDocumentPosition(projectsHeading) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(within(screen.getByRole("region", { name: "PPT Pro" }))
      .getByRole("treeitem", { name: "投委会汇报" })).toBeVisible();
    expect(within(screen.getByRole("region", { name: "任务" }))
      .getByRole("treeitem", { name: "普通任务" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "投委会汇报" }));
    expect(selectThread).toHaveBeenCalledWith("ppt-thread");
    fireEvent.click(pptPro);
    expect(openPptPro).toHaveBeenCalledOnce();
  });

  it("does not label 任务 empty while a search filters every task out", () => {
    render(
      <NavigationRail
        account={{ authenticated: true, access: "active", accountId: ACCOUNT_ID, capabilities: [] }}
        activeThreadId={null}
        onDeleteThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={vi.fn()}
        onSelectThread={vi.fn()}
        onToggleCollapsed={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={["ordinary-thread"]}
        threads={{
          "ordinary-thread": {
            id: "ordinary-thread",
            name: "普通任务",
            preview: "普通任务",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "/workspace",
            turns: [],
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话" }), {
      target: { value: "no-such-task" },
    });

    expect(screen.queryByRole("treeitem", { name: "普通任务" })).not.toBeInTheDocument();
    expect(screen.queryByText("暂无任务")).not.toBeInTheDocument();
  });

  it("reorders first-level sections without changing their contents", () => {
    render(
      <NavigationRail
        account={{ authenticated: true, access: "active", accountId: ACCOUNT_ID, capabilities: [] }}
        activeThreadId={null}
        onDeleteThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={vi.fn()}
        onSelectThread={vi.fn()}
        onToggleCollapsed={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={[]}
        threads={{}}
      />,
    );
    const selected = screen.getByRole("button", { name: "首页" }).closest(".rail-order-item");
    const projects = screen.getByRole("heading", { name: "项目" }).closest(".rail-order-item");
    expect(selected).not.toBeNull();
    expect(projects).not.toBeNull();
    const transfer = {
      effectAllowed: "move",
      dropEffect: "move",
      getData: vi.fn((type: string) => type === NAVIGATION_DRAG_TYPE
        ? JSON.stringify({ kind: "section", id: "projects" })
        : ""),
      setData: vi.fn(),
      types: [NAVIGATION_DRAG_TYPE],
    };
    fireEvent.dragOver(selected as Element, { dataTransfer: transfer });
    fireEvent.drop(selected as Element, { dataTransfer: transfer });

    expect(JSON.parse(localStorage.getItem(navigationStorageKey) ?? "{}"))
      .toMatchObject({
        primarySectionOrder: [
          "projects",
          "selectedChannel",
          "researchRepository",
          "meeting",
          "quickstart",
          "integrations",
          "pptPro",
          "library",
          "todos",
          "tasks",
        ],
      });
    expect(
      screen.getByRole("heading", { name: "项目" }).compareDocumentPosition(
        screen.getByRole("button", { name: "首页" }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders the compact Cata hierarchy and filters threads locally", () => {
    const toggle = vi.fn();
    const openSettings = vi.fn();
    const openIntegrations = vi.fn();
    const openSelectedChannel = vi.fn();
    const openResearchRepository = vi.fn();
    const openQuickStart = vi.fn();
    const openMeetingMinutes = vi.fn();
    const newThread = vi.fn();
    render(
      <NavigationRail
        account={{
          authenticated: true,
          access: "active",
          capabilities: [],
          user: {
            id: "user-1",
            email: "user@example.com",
            name: "Cata User",
            role: "developer",
          },
        }}
        activeThreadId="thread-a"
        onDeleteThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={newThread}
        onOpenIntegrations={openIntegrations}
        onOpenMeetingMinutes={openMeetingMinutes}
        onOpenProject={vi.fn()}
        onOpenQuickStart={openQuickStart}
        onOpenSettings={openSettings}
        onOpenSelectedChannel={openSelectedChannel}
        onOpenResearchRepository={openResearchRepository}
        onSelectThread={vi.fn()}
        onToggleCollapsed={toggle}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={["thread-a", "thread-b"]}
        threads={{
          "thread-a": {
            id: "thread-a",
            name: null,
            preview: "Alpha research",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/projects/alpha",
            turns: [],
          },
          "thread-b": {
            id: "thread-b",
            name: null,
            preview: "Beta model",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/projects/beta",
            threadSource: "catalyst:quickstart:company-research",
            turns: [],
          },
        }}
      />,
    );

    const windowTools = document.querySelector(".rail-window-tools");
    const brand = screen.getByLabelText("Cata");
    expect(brand).toHaveClass("rail-brand");
    expect(brand.querySelector("[data-catalyst-mark]")).toBeInTheDocument();
    expect(
      windowTools!.compareDocumentPosition(brand) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const collapse = screen.getByRole("button", { name: "收起侧栏" });
    expect(collapse).toBeEnabled();
    fireEvent.click(collapse);
    expect(toggle).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "搜索对话" })).toBeVisible();
    const newTask = screen.getByRole("button", { name: "新建任务" });
    const quickStart = screen.getByRole("button", { name: "打开快速启动" });
    const meeting = screen.getByRole("button", { name: "打开会议纪要" });
    const projectsHeading = screen.getByRole("heading", { name: "项目" });
    const tasksHeading = screen.getByRole("heading", { name: "任务" });
    expect(newTask.closest(".rail-conversation-scroll")).toBeNull();
    expect(quickStart.closest(".rail-conversation-scroll")).not.toBeNull();
    expect(newTask.compareDocumentPosition(quickStart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(meeting.compareDocumentPosition(quickStart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(quickStart.compareDocumentPosition(projectsHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(projectsHeading.compareDocumentPosition(tasksHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(newTask);
    expect(newThread).toHaveBeenLastCalledWith({ type: "standard" });
    fireEvent.click(screen.getByRole("button", { name: "在任务中新建任务" }));
    expect(newThread).toHaveBeenLastCalledWith(
      { type: "standard" },
      { type: "temporary" },
    );
    fireEvent.click(quickStart);
    expect(openQuickStart).toHaveBeenCalledOnce();
    expect(quickStart).toHaveAttribute("aria-expanded", "false");
    expect(within(screen.getByRole("region", { name: "快速启动" }))
      .queryByText("Beta model")).not.toBeInTheDocument();
    fireEvent.click(quickStart);
    expect(openQuickStart).toHaveBeenCalledTimes(2);
    expect(quickStart).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByRole("region", { name: "快速启动" }))
      .queryByText("Beta model")).toBeVisible();
    fireEvent.click(meeting);
    expect(openMeetingMinutes).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "自动化" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "筛选对话" })).not.toBeInTheDocument();
    const plugins = screen.getByRole("button", { name: "技能库" });
    expect(plugins).toBeEnabled();
    fireEvent.click(plugins);
    expect(openIntegrations).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Insights" })).not.toBeInTheDocument();
    const selectedChannel = screen.getByRole("button", { name: "首页" });
    expect(selectedChannel).toBeEnabled();
    fireEvent.click(selectedChannel);
    expect(openSelectedChannel).toHaveBeenCalledOnce();
    const researchRepository = screen.getByRole("button", { name: "研报仓库" });
    fireEvent.click(researchRepository);
    expect(openResearchRepository).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "量子行业深度研究" }))
      .not.toBeInTheDocument();
    expect(
      selectedChannel.compareDocumentPosition(researchRepository)
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      researchRepository.compareDocumentPosition(plugins)
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Cata" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加项目" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "设置" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(openSettings).toHaveBeenCalledOnce();

    const tasks = screen.getByRole("region", { name: "任务" });
    const quick = screen.getByRole("region", { name: "快速启动" });
    expect(within(tasks).getByText("Alpha research")).toBeVisible();
    expect(within(quick).getByText("Beta model")).toBeVisible();
    expect(within(tasks).getByRole("treeitem", { name: "Alpha research" })).toHaveAttribute(
      "aria-level",
      "2",
    );
    expect(within(quick).getByRole("treeitem", { name: "Beta model" })).toHaveAttribute(
      "aria-level",
      "2",
    );
    expect(screen.queryByRole("region", { name: "研报仓库" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    const search = screen.getByRole("searchbox", { name: "搜索对话" });
    fireEvent.change(search, { target: { value: "alpha" } });

    expect(within(tasks).getByText("Alpha research")).toBeVisible();
    expect(screen.queryByText("Beta model")).not.toBeInTheDocument();
  });

  it("searches native names and delegates archive opening without replacing the rail", () => {
    const openArchived = vi.fn();
    render(
      <NavigationRail
        account={{ authenticated: true, access: "active", capabilities: [] }}
        activeThreadId={null}
        onArchiveThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onForkThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={vi.fn()}
        onOpenArchived={openArchived}
        onRenameThread={vi.fn()}
        onRollbackLastTurn={vi.fn()}
        onSelectThread={vi.fn()}
        onSetThreadPinned={vi.fn()}
        onToggleCollapsed={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadMetadata={{}}
        threadOrder={["thread-a"]}
        threads={{
          "thread-a": {
            id: "thread-a",
            name: "季度研究",
            preview: "Alpha research",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/projects/alpha",
            turns: [],
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话" }), {
      target: { value: "季度" },
    });
    expect(screen.getByRole("button", { name: "季度研究" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(openArchived).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "季度研究" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新建任务" })).toBeVisible();
  });

  it("moves a project conversation back to Tasks while preserving protected conversations", () => {
    const onMoveThread = vi.fn();
    const commonProps: ComponentProps<typeof NavigationRail> = {
      account: { authenticated: true, access: "active", capabilities: [] },
      activeThreadId: null,
      onDeleteThread: vi.fn(),
      onLogout: vi.fn(),
      onMoveThread,
      onNewThread: vi.fn(),
      onSelectThread: vi.fn(),
      onToggleCollapsed: vi.fn(),
      placements: {
        "thread-project": {
          threadId: "thread-project",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 1,
          updatedAt: 1,
        },
      },
      projectOrder: ["project-1"],
      projects: {
        "project-1": {
          id: "project-1",
          name: "Alpha",
          root: "D:/projects/alpha",
          createdAt: 1,
          updatedAt: 1,
        },
      },
      tasksByProject: { "project-1": [] },
      threadOrder: ["thread-project"],
      threads: {
        "thread-project": {
          id: "thread-project",
          name: "Project research",
          preview: "Project research",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/projects/alpha",
          turns: [],
        },
      },
    };
    const { rerender } = render(<NavigationRail {...commonProps} />);
    const tasks = screen.getByRole("region", { name: "任务" });
    const dataTransfer = {
      dropEffect: "none",
      getData: vi.fn(() => "thread-project"),
      types: [THREAD_DRAG_TYPE],
    } as unknown as DataTransfer;

    expect(fireEvent.dragOver(tasks, { dataTransfer })).toBe(false);
    expect(tasks).toHaveAttribute("data-drop-active", "true");
    fireEvent.drop(tasks, { dataTransfer });

    expect(onMoveThread).toHaveBeenCalledWith("thread-project", { type: "temporary" });
    expect(tasks).not.toHaveAttribute("data-drop-active");

    onMoveThread.mockClear();
    rerender(
      <NavigationRail
        {...commonProps}
        protectedThreadIds={new Set(["thread-project"])}
      />,
    );
    fireEvent.drop(screen.getByRole("region", { name: "任务" }), { dataTransfer });
    expect(onMoveThread).not.toHaveBeenCalled();
  });
});

describe("NavigationRail composition owners", () => {
  it("keeps product actions in the primary sections owner", () => {
    const onOpenSelectedChannel = vi.fn();
    const onOpenResearchRepository = vi.fn();
    render(
      <NavigationRailPrimarySections
        activeThreadId={null}
        onDeleteThread={vi.fn()}
        onNewThread={vi.fn()}
        onOpenResearchRepository={onOpenResearchRepository}
        onOpenSelectedChannel={onOpenSelectedChannel}
        onSelectThread={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={[]}
        threads={{}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    fireEvent.click(screen.getByRole("button", { name: "研报仓库" }));

    expect(onOpenSelectedChannel).toHaveBeenCalledOnce();
    expect(onOpenResearchRepository).toHaveBeenCalledOnce();
  });

  it("labels empty 项目 and 任务 sections", () => {
    render(
      <NavigationRailPrimarySections
        activeThreadId={null}
        onDeleteThread={vi.fn()}
        onNewThread={vi.fn()}
        onSelectThread={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={[]}
        threads={{}}
      />,
    );

    expect(within(screen.getByRole("group", { name: "projects" })).getByText("暂无项目"))
      .toBeVisible();
    expect(within(screen.getByRole("region", { name: "任务" })).getByText("暂无任务"))
      .toBeVisible();
  });

  it("persists primary-section order through the order controller", () => {
    const { result } = renderHook(() => useNavigationOrder({
      meeting: { all: [], collapsed: [], remaining: 0 },
      pptPro: { all: [], collapsed: [], remaining: 0 },
      quickstart: { all: [], collapsed: [], remaining: 0 },
      tasks: { all: [], collapsed: [], remaining: 0 },
    }, {}, {}, ACCOUNT_ID));

    act(() => result.current.reorderPrimarySection("projects", "selectedChannel"));

    expect(JSON.parse(localStorage.getItem(navigationStorageKey) ?? "{}"))
      .toMatchObject({
        primarySectionOrder: [
          "projects",
          "selectedChannel",
          "researchRepository",
          "meeting",
          "quickstart",
          "integrations",
          "pptPro",
          "library",
          "todos",
          "tasks",
        ],
      });
  });

  it("keeps pinned conversations above a saved manual order", () => {
    localStorage.setItem(navigationStorageKey, JSON.stringify({
      threadOrderByScope: { tasks: ["normal", "pinned"] },
    }));
    const threads = {
      pinned: {
        id: "pinned",
        name: "Pinned",
        preview: "Pinned",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "/workspace",
        turns: [],
      },
      normal: {
        id: "normal",
        name: "Normal",
        preview: "Normal",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "/workspace",
        turns: [],
      },
    };

    const { result } = renderHook(() => useNavigationOrder({
      meeting: { all: [], collapsed: [], remaining: 0 },
      pptPro: { all: [], collapsed: [], remaining: 0 },
      quickstart: { all: [], collapsed: [], remaining: 0 },
      tasks: { all: ["pinned", "normal"], collapsed: ["pinned", "normal"], remaining: 0 },
    }, threads, {
      pinned: { threadId: "pinned", pinned: true },
      normal: { threadId: "normal", pinned: false },
    }, ACCOUNT_ID));

    expect(result.current.orderedNavigation.tasks.all).toEqual(["pinned", "normal"]);
  });

  it("keeps account actions in the footer owner", () => {
    const onOpenArchived = vi.fn();
    const onOpenSettings = vi.fn();
    const onLogout = vi.fn();
    const onRefreshAccountUsage = vi.fn();
    render(
      <NavigationRailAccountFooter
        account={{ authenticated: true, access: "active", capabilities: [] }}
        accountUsage={{
          rateLimits: { status: "unavailable" },
          tokenUsage: { status: "unavailable" },
          points: { status: "unavailable" },
        }}
        onLogout={onLogout}
        onOpenArchived={onOpenArchived}
        onOpenSettings={onOpenSettings}
        onRefreshAccountUsage={onRefreshAccountUsage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "账户用量" }));
    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(screen.queryByRole("button", { name: "技能库" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));

    expect(onOpenArchived).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(onLogout).toHaveBeenCalledOnce();
    expect(onRefreshAccountUsage).toHaveBeenCalledOnce();
  });

  it("keeps frame ARIA state and searches thread cwd", () => {
    render(
      <NavigationRail
        account={{ authenticated: true, access: "active", capabilities: [] }}
        activeThreadId={null}
        canBack
        canForward={false}
        onDeleteThread={vi.fn()}
        onLogout={vi.fn()}
        onNewThread={vi.fn()}
        onSelectThread={vi.fn()}
        onToggleCollapsed={vi.fn()}
        placements={{}}
        projectOrder={[]}
        projects={{}}
        tasksByProject={{}}
        threadOrder={["alpha", "beta"]}
        threads={{
          alpha: {
            id: "alpha",
            name: "同名任务",
            preview: "同样摘要",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/workspace/alpha",
            turns: [],
          },
          beta: {
            id: "beta",
            name: "同名任务",
            preview: "同样摘要",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/workspace/beta",
            turns: [],
          },
        }}
        width={318}
      />,
    );

    expect(screen.getByRole("separator", { name: "调整侧栏宽度" }))
      .toHaveAttribute("aria-valuenow", "318");
    const backButton = screen.getByRole("button", { name: "后退" });
    const forwardButton = screen.getByRole("button", { name: "前进" });
    expect(backButton).toBeEnabled();
    expect(backButton).not.toHaveAttribute("title");
    expect(forwardButton).toBeDisabled();
    expect(forwardButton).not.toHaveAttribute("title");

    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话" }), {
      target: { value: "/beta" },
    });

    expect(screen.getAllByRole("treeitem", { name: "同名任务" })).toHaveLength(1);
  });
});
