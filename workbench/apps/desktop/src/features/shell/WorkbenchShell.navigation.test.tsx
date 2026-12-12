// Core regression: navigation, settings/library entry and contained action rejection.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.navigation.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import { resolve } from "node:path";
import { readCssEntry } from "../../test/read-css-entry";
import { WorkbenchShell } from "./WorkbenchShell";
// Boundary: Renderer integration tests for Workbench shell orchestration.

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

import { useState } from "react";

import { initialWorkbenchState } from "../../state/workbench-store";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

const shellCss = readCssEntry(
  resolve(process.cwd(), "src/features/shell/WorkbenchShell.css"),
);
const conversationCss = readCssEntry(
  resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"),
);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WorkbenchShell navigation", () => {
  it("gives the Cata rail brand more visual prominence", () => {
    expect(shellCss).toMatch(
      /\.rail-brand\s*\{[^}]*gap:\s*9px[^}]*height:\s*40px/s,
    );
    expect(shellCss).toMatch(
      /\.rail-brand-mark\s*\{[^}]*width:\s*28px[^}]*height:\s*28px/s,
    );
    expect(shellCss).toMatch(/\.rail-brand-name\s*\{[^}]*mask:[^;]*cata-wordmark-small\.svg/s);
  });

  it("keeps project action dialog copy readable across themes", () => {
    expect(shellCss).toMatch(
      /\.thread-action-dialog\s*\{[^}]*color:\s*var\(--cw-text\)/s,
    );
    expect(shellCss).toMatch(
      /\.thread-action-dialog h2\s*\{[^}]*color:\s*var\(--cw-text\)/s,
    );
    expect(shellCss).toMatch(
      /\.thread-action-dialog \.secondary-button\s*\{[^}]*color:\s*var\(--cw-text\)/s,
    );
  });

  it("keeps quick-start and meeting labels aligned with primary navigation sizing", () => {
    expect(shellCss).toMatch(
      /\.conversation-history-launcher\s*\{[^}]*gap:\s*10px[^}]*font-size:\s*13\.5px/s,
    );
    expect(shellCss).toMatch(
      /\.new-thread-button > svg,\s*\.rail-nav-button > svg,\s*\.rail-feature-button > svg,\s*\.conversation-history-launcher > svg\s*\{[^}]*flex:\s*0 0 16px[^}]*width:\s*16px[^}]*height:\s*16px/s,
    );
  });

  it("uses a taller, lighter navigation rhythm for Chinese labels", () => {
    expect(shellCss).toMatch(
      /\.navigation-rail\s*\{[^}]*font-family:\s*-apple-system[^}]*font-size:\s*13px[^}]*line-height:\s*1\.45/s,
    );
    expect(shellCss).toMatch(
      /\.thread-row \.thread-row-title\s*\{[^}]*font-size:\s*13\.5px[^}]*font-weight:\s*450[^}]*line-height:\s*20px/s,
    );
    expect(shellCss).toMatch(
      /\.conversation-group-row\s*\{[^}]*height:\s*30px[^}]*font-size:\s*13px[^}]*font-weight:\s*500/s,
    );
  });

  it("uses the full empty workspace and hides conversation-only navigation", () => {
    render(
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

    expect(
      screen.getByRole("heading", { name: "今天让我帮你做点什么？" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /历史指令/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /产物，/ }),
    ).not.toBeInTheDocument();
    expect(conversationCss).toMatch(
      /\.conversation-workspace\.is-empty \.conversation-stage\s*\{[^}]*flex:\s*1 1 auto/s,
    );
    expect(conversationCss).toMatch(
      /\.new-task-welcome\s*\{[^}]*1040px[^}]*justify-content:\s*safe center/s,
    );
  });

  it("reserves one draggable titlebar row and moves the expand control into it", () => {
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

    const titlebar = container.querySelector<HTMLElement>(
      ".window-titlebar-drag-region",
    );
    expect(titlebar).toBeInTheDocument();
    expect(
      within(titlebar!).getByRole("button", { name: "切换辅助面板" }),
    ).toBeVisible();
    expect(
      within(titlebar!).getByRole("button", { name: "切换文件树" }),
    ).toBeVisible();
    expect(container.querySelector(".workbench-header")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));

    expect(
      within(titlebar!).getByRole("button", { name: "展开侧栏" }),
    ).toBeVisible();
    expect(screen.getAllByRole("button", { name: "展开侧栏" })).toHaveLength(1);
    expect(shellCss).toMatch(
      /\.window-titlebar-drag-region\s*\{[^}]*app-region:\s*drag/s,
    );
    expect(shellCss).toMatch(
      /\.window-titlebar-button\s*\{[^}]*app-region:\s*no-drag/s,
    );
    expect(shellCss).toMatch(
      /:root\[data-desktop-platform="darwin"\] \.rail-window-tools\s*\{[^}]*padding:\s*0 8px 0 84px/s,
    );
    expect(shellCss).toMatch(
      /\.rail-window-tools\s*\{[^}]*margin:\s*-8px -8px 0/s,
    );
    expect(shellCss).toMatch(
      /\.rail-window-tools \.rail-icon-button\s*\{[^}]*width:\s*32px[^}]*height:\s*32px/s,
    );
  });

  it("opens Settings without unmounting the Composer and restores keyboard focus", async () => {
    const onRefreshRuntimeDiagnostics = vi.fn(async () => undefined);
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            activeThreadId: "thread-1",
            threadOrder: ["thread-1"],
            settings: {
              revision: 1,
              appearance: { theme: "catalyst", language: "zh-CN" },
              privacy: { showReasoning: true },
              permissions: {
                approvalPolicy: "onRequest",
                sandbox: "workspaceWrite",
              },
            },
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "active answer",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "completed",
                    items: [
                      {
                        id: "agent-1",
                        kind: "agentMessage",
                        state: "completed",
                        text: "active answer",
                      },
                    ],
                  },
                ],
              },
            },
          },
          false,
          {
            settings: {
              refreshRuntimeDiagnostics: onRefreshRuntimeDiagnostics,
            },
          },
        )}
      />,
    );

    expect(screen.getAllByText("active answer")).toHaveLength(2);
    const composer = screen.getByLabelText("发送消息");
    fireEvent.change(composer, { target: { value: "preserve this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();
    expect(screen.getByRole("button", { name: "关闭设置" })).toHaveFocus();
    expect(onRefreshRuntimeDiagnostics).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("region", { name: "设置" }), {
      key: "Escape",
    });
    expect(screen.getAllByText("active answer")).toHaveLength(2);
    expect(screen.getByLabelText("发送消息")).toHaveValue(
      "preserve this draft",
    );
    await waitFor(() =>
      expect(screen.getByLabelText("发送消息")).toHaveFocus(),
    );
  });

  it("contains rejected diagnostics actions inside the Settings surface", async () => {
    let rejectDiagnostics!: (error: Error) => void;
    const diagnostics = new Promise<void>((_resolve, reject) => {
      rejectDiagnostics = reject;
    });
    const refreshRuntimeDiagnostics = vi.fn(() => diagnostics);
    render(
      <WorkbenchShell
        {...shellBindings(
          { ...initialWorkbenchState(), rootState: "ready" },
          false,
          { settings: { refreshRuntimeDiagnostics } },
        )}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(refreshRuntimeDiagnostics).toHaveBeenCalledOnce();
    await act(async () => {
      rejectDiagnostics(new Error("raw diagnostics failure"));
    });
    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();
  });

  it("opens the skill library and routes catalog actions through the shell boundary", async () => {
    const onInstallPlugin = vi.fn(async () => undefined);
    const onNewThread = vi.fn();
    function Harness() {
      const [draftThread, setDraftThread] = useState(false);
      return (
        <WorkbenchShell
          draftThread={draftThread}
          {...shellBindings(
            {
              ...initialWorkbenchState(),
              rootState: "ready",
              activeThreadId: "thread-1",
              threadOrder: ["thread-1"],
              threads: {
                "thread-1": {
                  id: "thread-1",
                  name: "Research",
                  preview: "hello",
                  ephemeral: false,
                  modelProvider: "catalyst",
                  cwd: "D:/workspace",
                  turns: [],
                },
              },
              integration: {
                ...initialWorkbenchState().integration,
                catalog: {
                  skills: [],
                  plugins: [
                    {
                      id: "drive",
                      version: null,
                      availableVersion: "1.0.0",
                      updateAvailable: false,
                      displayName: "Drive",
                      description: null,
                      trust: "reviewed",
                      installed: false,
                      enabled: false,
                      permissions: [],
                      capabilityRoots: [],
                    },
                  ],
                },
                mcp: { servers: [], stdioRecipes: [] },
              },
            },
            draftThread,
            {
              integrations: { onInstallPlugin: onInstallPlugin },
              conversation: {
                newThread: () => {
                  onNewThread();
                  setDraftThread(true);
                },
              },
            },
          )}
        />
      );
    }
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "技能库" }));
    expect(screen.getByRole("heading", { name: "技能库" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Plugin" }));
    fireEvent.click(screen.getAllByRole("button", { name: "添加 Plugin" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "添加 Drive" }));
    await waitFor(() => expect(onInstallPlugin).toHaveBeenCalledWith("drive"));
    fireEvent.click(screen.getByRole("button", { name: "关闭工具库" }));

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    const expand = screen.getByRole("button", { name: "展开侧栏" });
    expect(expand).toBeVisible();
    fireEvent.click(expand);
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "新建 Plugin" }));
    expect(onNewThread).toHaveBeenCalledOnce();
    expect(
      (screen.getByLabelText("发送消息") as HTMLTextAreaElement).value,
    ).toContain("创建一个 Plugin");
  });
  it("hides every deferred view and utility placeholder", () => {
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

    expect(
      screen.queryByRole("group", { name: "对话视图" }),
    ).not.toBeInTheDocument();
    for (const label of [
      "网格视图",
      "列表视图",
      "单列视图",
      "任务列表",
      "终端",
      "检查器",
    ]) {
      expect(
        screen.queryByRole("button", { name: label }),
      ).not.toBeInTheDocument();
    }
    expect(container.querySelector(".workbench-title")).toBeNull();
    expect(container.querySelector(".composer-caption")).toBeNull();
  });

  // Settings itself is the vehicle now: this used to switch views by clicking through to the
  // Provider page, which no longer has an entry point. The draft-preservation contract is what the
  // test is for, so it keeps a view switch — and also pins the removal, since a reinstated button
  // would be the one thing that makes the second assertion fail.
  it("opens settings without losing the Composer draft, and offers no route to Provider 与凭据", async () => {
    render(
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
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "保留这个草稿" } });

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("heading", { name: "设置" })).toBeVisible();
    // The product does not disclose which models it runs on, and this page named every provider
    // and model id on screen.
    expect(
      screen.queryByRole("button", { name: "Provider 与凭据" }),
    ).not.toBeInTheDocument();
    expect(input).toHaveValue("保留这个草稿");

    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(input).toBeVisible();
    expect(input).toHaveValue("保留这个草稿");
    await waitFor(() => expect(input).toHaveFocus());
  });
});
