// Core regression: workspace interaction, file/artifact operations and recovery.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.workspace.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import { resolve } from "node:path";
import { readCssEntry } from "../../test/read-css-entry";
import { WorkbenchShell } from "./WorkbenchShell";
// Boundary: Renderer integration tests for Workbench shell orchestration.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialWorkbenchState } from "../../state/workbench-store";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    },
  );
});

const conversationCss = readCssEntry(
  resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"),
);

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WorkbenchShell workspace", () => {
  it("keeps the recovered-history status stable until it is explicitly dismissed", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    const state = {
      ...initialWorkbenchState(),
      rootState: "ready" as const,
      legacyHistoryNotice: true,
    };
    render(
      <WorkbenchShell
        {...shellBindings(state, false, {
          shell: { dismissLegacyHistoryNotice: dismiss },
        })}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("历史记录已恢复");
    const close = screen.getByRole("button", { name: "关闭历史恢复提示" });
    close.focus();
    expect(close).toHaveFocus();
    vi.advanceTimersByTime(5_000);
    expect(screen.getByRole("status")).toHaveTextContent("历史记录已恢复");
    expect(close).toHaveFocus();
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.click(close);
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("passes account quota and refresh through to the bottom-left avatar", async () => {
    const onRefreshAccountUsage = vi.fn(async () => undefined);
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            account: {
              authenticated: true,
              access: "active",
              capabilities: [],
              user: {
                id: "user-1",
                email: "rupeet@example.com",
                name: "rupeet",
                role: "user",
              },
            },
            accountUsage: {
              rateLimits: { status: "unavailable" },
              tokenUsage: { status: "unavailable" },
              points: {
                status: "available",
                remainingPoints: 1_000,
                grantedPoints: 1_000,
                resetsAt: null,
              },
            },
          },
          false,
          { shell: { refreshAccountUsage: onRefreshAccountUsage } },
        )}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "账户用量" }));
    await waitFor(() => expect(screen.getByText("1,000 积分")).toBeVisible());
    expect(onRefreshAccountUsage).toHaveBeenCalledOnce();
  });

  it("keeps project files closed in a new conversation until the user opens them", async () => {
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        hide: vi.fn(async () => undefined),
        show: vi.fn(async () => ({ connected: false })),
      },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect() {}
        observe() {}
        unobserve() {}
      },
    );
    const onSend = vi.fn(async () => undefined);
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            activeProjectId: null,
            draftPlacement: { type: "projectRoot", projectId: "project-1" },
            filePagesByRoot: {
              "project:project-1": {
                "": {
                  rootKey: "project:project-1",
                  directory: "",
                  entries: [
                    {
                      rootKey: "project:project-1",
                      relativePath: "README.md",
                      name: "README.md",
                      kind: "file",
                      size: 12,
                      modifiedAt: null,
                    },
                  ],
                  newEntries: [],
                  nextOffset: null,
                  revision: "root-1",
                },
              },
            },
            projectOrder: ["project-1"],
            projects: {
              "project-1": {
                id: "project-1",
                name: "Alpha",
                root: "D:/work/alpha",
                createdAt: 1,
                updatedAt: 1,
              },
            },
            rootState: "ready",
          },
          true,
          { conversation: { send: onSend } },
        )}
        draftThread
      />,
    );

    expect(
      screen.queryByRole("complementary", { name: "文件树" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    expect(
      await screen.findByRole("treeitem", { name: /README\.md/ }),
    ).toBeVisible();
    expect(screen.queryByText("请先打开一个项目。")).not.toBeInTheDocument();
  });

  it("routes file-search files to Preview without merging directories into the auxiliary panel", async () => {
    const openProjectFile = vi.fn(async () => undefined);
    const readFileBytes = vi.fn(async () => ({
      status: "ok" as const,
      name: "README.md",
      mimeType: "text/markdown",
      base64: "cHJldmlldyBib2R5",
    }));
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        hide: vi.fn(async () => undefined),
        show: vi.fn(async () => ({ connected: false })),
      },
      openProjectFile,
      readFileBytes,
      readWorkspaceFileBytes: readFileBytes,
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect() {}
        observe() {}
        unobserve() {}
      },
    );
    const onSearchFiles = vi.fn(
      async (
        _target: { type: "project"; projectId: string },
        query: string,
      ) => ({
        query,
        matches:
          query === "readme"
            ? [
                {
                  rootKey: "project:project-1",
                  relativePath: "docs/README.md",
                  name: "README.md",
                  kind: "file" as const,
                  score: 100,
                  indices: [0, 1, 2, 3, 4, 5],
                },
              ]
            : [
                {
                  rootKey: "project:project-1",
                  relativePath: "docs",
                  name: "docs",
                  kind: "directory" as const,
                  score: 100,
                  indices: [0, 1, 2, 3],
                },
              ],
      }),
    );
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            draftPlacement: { type: "projectRoot", projectId: "project-1" },
            filePagesByRoot: {
              "project:project-1": {
                "": {
                  rootKey: "project:project-1",
                  directory: "",
                  entries: [],
                  newEntries: [],
                  nextOffset: null,
                  revision: "root-1",
                },
              },
            },
            projectOrder: ["project-1"],
            projects: {
              "project-1": {
                id: "project-1",
                name: "Alpha",
                root: "D:/work/alpha",
                createdAt: 1,
                updatedAt: 1,
              },
            },
            rootState: "ready",
          },
          true,
          { workspace: { searchFiles: onSearchFiles } },
        )}
        draftThread
      />,
    );

    expect(
      screen.queryByRole("complementary", { name: "文件树" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    fireEvent.click(screen.getByRole("button", { name: "搜索文件" }));
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
      target: { value: "readme" },
    });
    fireEvent.click(
      await screen.findByRole("option", { name: "文件 docs/README.md" }),
    );

    expect(screen.getByRole("tab", { name: "README.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("preview body")).toBeVisible();
    expect(readFileBytes).toHaveBeenCalledWith(
      { type: "project", projectId: "project-1" },
      "docs/README.md",
    );
    expect(screen.getByRole("complementary", { name: "文件树" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "切换辅助面板" }));
    expect(
      screen.queryByRole("complementary", { name: "辅助面板" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "切换辅助面板" }));
    expect(screen.getByRole("tab", { name: "浏览器" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "搜索文件" }));
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
      target: { value: "docs" },
    });
    fireEvent.click(await screen.findByRole("option", { name: "文件夹 docs" }));

    expect(openProjectFile).not.toHaveBeenCalled();
  });

  it("locates a current-conversation instruction from the floating navigator", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            activeThreadId: "thread-1",
            rootState: "ready",
            threadOrder: ["thread-1"],
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "second request",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "completed",
                    items: [
                      {
                        id: "user-1",
                        kind: "userMessage",
                        state: "completed",
                        text: "first request",
                      },
                    ],
                  },
                  {
                    id: "turn-2",
                    state: "completed",
                    items: [
                      {
                        id: "user-2",
                        kind: "userMessage",
                        state: "completed",
                        text: "second request",
                      },
                    ],
                  },
                ],
              },
            },
          },
          false,
          {},
        )}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "历史指令" }));
    fireEvent.click(
      screen.getByRole("button", { name: "定位到指令 1：first request" }),
    );

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "center",
      });
      expect(
        document.querySelector('[data-conversation-item-id="user-1"]'),
      ).toHaveClass("is-navigation-target");
    });
  });

  it("keeps an independent persisted and resizable explorer width", async () => {
    localStorage.setItem("catalyst.workspace-explorer.width.v1", "800");
    vi.stubGlobal("innerWidth", 2_016);
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        back: vi.fn(async () => undefined),
        forward: vi.fn(async () => undefined),
        hide: vi.fn(async () => undefined),
        open: vi.fn(async () => undefined),
        reload: vi.fn(async () => undefined),
        show: vi.fn(async () => ({ connected: false })),
        status: vi.fn(async () => ({ connected: false })),
      },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect() {}
        observe() {}
        unobserve() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      bottom: 0,
      height: 0,
      left: 0,
      right: 1_760,
      toJSON: () => ({}),
      top: 0,
      width: 1_760,
      x: 0,
      y: 0,
    });

    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {},
        )}
        draftThread
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    const surface = container.querySelector<HTMLElement>(
      ".conversation-surface",
    );
    const panel = screen.getByRole("complementary", { name: "文件树" });
    expect(panel).toHaveStyle({ "--catalyst-docked-panel-width": "800px" });
    expect(surface).toContainElement(panel);

    fireEvent.pointerDown(
      screen.getByRole("separator", { name: "调整文件树宽度" }),
      { clientX: 1_040 },
    );
    fireEvent.pointerMove(window, { clientX: 944 });
    fireEvent.pointerUp(window);
    await waitFor(() => {
      expect(panel).toHaveStyle({ "--catalyst-docked-panel-width": "816px" });
    });
  });

  it("wires native thread metadata and archived lifecycle actions", async () => {
    const loadArchived = vi.fn();
    const setPinned = vi.fn();
    const unarchive = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            threadOrder: ["active-1"],
            threads: {
              "active-1": {
                id: "active-1",
                name: "当前报告",
                preview: "current",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/work",
                turns: [],
              },
            },
            archivedThreadOrder: ["archived-1"],
            archivedThreads: {
              "archived-1": {
                id: "archived-1",
                name: "历史报告",
                preview: "archived",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/work",
                turns: [],
              },
            },
            threadMetadata: {
              "active-1": { threadId: "active-1", pinned: false },
            },
          },
          false,
          {
            workspace: {
              loadArchived: loadArchived,
              setThreadPinned: setPinned,
              unarchiveThread: unarchive,
            },
          },
        )}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    fireEvent.click(screen.getByRole("button", { name: "确认置顶" }));
    expect(setPinned).toHaveBeenCalledWith("active-1", true);

    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(loadArchived).toHaveBeenCalledOnce();
    expect(screen.getByRole("treeitem", { name: "历史报告" })).toBeVisible();
    const archivedPage = screen.getByRole("region", { name: "归档中心" });
    expect(
      within(archivedPage).queryByRole("button", { name: "对话操作" }),
    ).not.toBeInTheDocument();
    fireEvent.click(within(archivedPage).getByRole("button", { name: "恢复" }));
    expect(unarchive).toHaveBeenCalledWith("archived-1");
  });

  it("wires project group creation through the navigation rail", async () => {
    const createGroup = vi.fn(async () => ({
      id: "group-created",
      projectId: "project-1",
      parentTaskId: null,
      title: "Planning",
      archivedAt: null,
      createdAt: 2,
      updatedAt: 2,
    }));
    const newThread = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            projectOrder: ["project-1"],
            projects: {
              "project-1": {
                id: "project-1",
                name: "Alpha",
                root: "D:/work/alpha",
                createdAt: 1,
                updatedAt: 1,
              },
            },
            tasksByProject: {
              "project-1": [
                {
                  id: "group-1",
                  projectId: "project-1",
                  parentTaskId: null,
                  title: "Existing",
                  archivedAt: null,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
            },
          },
          false,
          {
            workspace: { createGroup: createGroup },
            conversation: { newThread: newThread },
          },
        )}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "在 Alpha 中新建分组" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "分组名称" }), {
      target: { value: "Planning" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建分组" }));

    await vi.waitFor(() =>
      expect(createGroup).toHaveBeenCalledWith("project-1", null, "Planning"),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "新建分组" }),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "在 Alpha 中新建对话" }),
    );
    expect(newThread).toHaveBeenLastCalledWith(
      { type: "standard" },
      { type: "projectRoot", projectId: "project-1" },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "在 Existing 中新建对话" }),
    );
    expect(newThread).toHaveBeenLastCalledWith(
      { type: "standard" },
      { type: "task", projectId: "project-1", taskId: "group-1" },
    );
  });

  it("keeps conversation UI state while native compact progresses and completes", async () => {
    const onCompact = vi.fn();
    const actions = {
      conversation: {
        compact: onCompact,
        prewarm: vi.fn(async () => undefined),
      },
    };
    const baseState = {
      ...initialWorkbenchState(),
      rootState: "ready" as const,
      activeThreadId: "thread-1",
      threadOrder: ["thread-1"],
      capabilities: [
        { id: "skill-1", version: "1.0.0", kind: "skill" as const },
      ],
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: {
            type: "task" as const,
            projectId: "project-1",
            taskId: "task-1",
          },
          revision: 3,
          updatedAt: 4,
        },
      },
      threads: {
        "thread-1": {
          id: "thread-1",
          name: null,
          preview: "hello",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [],
        },
      },
      contextUsageByThread: {
        "thread-1": {
          activeContextTokens: 90_000,
          autoCompactScopeTokens: 90_000,
          autoCompactScopeLimit: 115_200,
          fullContextWindowLimit: 128_000,
          tokensUntilCompaction: 25_200,
        },
      },
      accountUsage: {
        rateLimits: {
          status: "available" as const,
          primary: { usedPercent: 0, resetsAt: 1_783_651_200 },
          secondary: null,
        },
        tokenUsage: { status: "available" as const, lifetimeTokens: 0 },
        points: {
          status: "available" as const,
          remainingPoints: 6_820,
          grantedPoints: 10_000,
          resetsAt: 1_788_022_800_000,
        },
      },
    };
    const { container, rerender } = render(
      <WorkbenchShell {...shellBindings(baseState, false, actions)} />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "skill-1" }));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "skill-1" })).toBeChecked(),
    );
    const viewport = container.querySelector<HTMLElement>(
      ".conversation-viewport",
    )!;
    viewport.scrollTop = 37;

    fireEvent.click(screen.getByRole("button", { name: "压缩上下文" }));
    expect(onCompact).toHaveBeenCalledWith("thread-1");

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            compactingThreadIds: { "thread-1": true },
          },
          false,
          actions,
        )}
      />,
    );
    expect(
      screen.getByRole("status", { name: "正在压缩上下文" }),
    ).toBeVisible();
    expect(input).toHaveValue("keep this draft");
    expect(
      screen.getByRole("button", { name: "技能，已选 1 个" }),
    ).toBeInTheDocument();
    expect(viewport.scrollTop).toBe(37);
    expect(baseState.placements["thread-1"].target).toMatchObject({
      taskId: "task-1",
    });
    expect(screen.getByLabelText("上下文用量")).toHaveTextContent(
      "上下文90K/128K",
    );
    expect(screen.getByLabelText("上下文用量")).toHaveAttribute(
      "title",
      "有效上限 115.2K · 距自动压缩 25.2K",
    );
    expect(screen.queryByLabelText("账户用量状态")).not.toBeInTheDocument();

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            threads: {
              "thread-1": {
                ...baseState.threads["thread-1"],
                turns: [
                  {
                    id: "turn-compact",
                    state: "completed",
                    items: [
                      {
                        id: "compact-1",
                        kind: "contextCompaction",
                        state: "completed",
                      },
                    ],
                  },
                ],
              },
            },
          },
          false,
          actions,
        )}
      />,
    );
    expect(screen.queryByText("已压缩上下文")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "工作过程" }),
    ).not.toBeInTheDocument();
  });

  it("centers an empty draft and switches to the active timeline layout", () => {
    const actions = {};
    const { container, rerender } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          actions,
        )}
        draftThread
      />,
    );

    const empty = container.querySelector<HTMLElement>(
      ".conversation-workspace",
    );
    expect(empty).toHaveClass("is-empty");
    expect(empty?.querySelector(".composer-dock")).not.toBeNull();
    expect(screen.queryByText("开始一个新对话")).not.toBeInTheDocument();
    expect(conversationCss).toMatch(
      /\.conversation-workspace\.is-empty\s+\.composer-dock/s,
    );

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            activeThreadId: "thread-1",
            rootState: "ready",
            threadOrder: ["thread-1"],
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "hello",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [],
              },
            },
          },
          false,
          actions,
        )}
      />,
    );

    const active = container.querySelector<HTMLElement>(
      ".conversation-workspace",
    );
    expect(active).toHaveClass("is-active");
    expect(active?.querySelector(".conversation-viewport")).not.toBeNull();
    expect(conversationCss).toMatch(
      /\.conversation-workspace\.is-active\s+\.conversation-stage/s,
    );
  });

  it("restores and persists the navigation rail width after pointer resizing", () => {
    localStorage.setItem("catalyst.navigation-rail.width.v1", "300");
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {},
        )}
        draftThread
      />,
    );

    const app = container.querySelector<HTMLElement>(".catalyst-app");
    const separator = screen.getByRole("separator", { name: "调整侧栏宽度" });
    expect(app).toHaveStyle({ "--cw-rail-width": "300px" });
    expect(separator).toHaveAttribute("aria-valuenow", "300");

    fireEvent.pointerDown(separator, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 340, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 340, pointerId: 1 });

    expect(app).toHaveStyle({ "--cw-rail-width": "340px" });
    expect(localStorage.getItem("catalyst.navigation-rail.width.v1")).toBe(
      "340",
    );
  });

  it("collapses below the resize threshold and reveals a temporary edge overlay", () => {
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {},
        )}
        draftThread
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整侧栏宽度" });
    fireEvent.pointerDown(separator, { clientX: 256, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 110, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 110, pointerId: 2 });

    const app = container.querySelector(".catalyst-app");
    expect(app).toHaveClass("is-rail-collapsed");
    expect(
      screen.queryByRole("navigation", { name: "主导航" }),
    ).not.toBeInTheDocument();

    const edge = screen.getByLabelText("显示侧栏");
    fireEvent.pointerEnter(edge);
    expect(app).toHaveClass("is-rail-overlay");
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();

    fireEvent.pointerLeave(edge);
    expect(app).not.toHaveClass("is-rail-overlay");
    expect(
      screen.queryByRole("navigation", { name: "主导航" }),
    ).not.toBeInTheDocument();
  });

  it("pins the temporary overlay after resizing it to a fixed width", () => {
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {},
        )}
        draftThread
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    const edge = screen.getByLabelText("显示侧栏");
    fireEvent.pointerEnter(edge);
    const separator = screen.getByRole("separator", { name: "调整侧栏宽度" });
    fireEvent.pointerDown(separator, { clientX: 256, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 280, pointerId: 3 });
    fireEvent.pointerUp(window, { clientX: 280, pointerId: 3 });

    expect(container.querySelector(".catalyst-app")).not.toHaveClass(
      "is-rail-collapsed",
    );
    expect(container.querySelector(".catalyst-app")).not.toHaveClass(
      "is-rail-overlay",
    );
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();
    expect(localStorage.getItem("catalyst.navigation-rail.width.v1")).toBe(
      "280",
    );
  });

  it("still collapses and restores the sidebar with explicit controls", () => {
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {},
        )}
        draftThread
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(container.querySelector(".catalyst-app")).toHaveClass(
      "is-rail-collapsed",
    );
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(container.querySelector(".catalyst-app")).not.toHaveClass(
      "is-rail-collapsed",
    );
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();
  });
});
