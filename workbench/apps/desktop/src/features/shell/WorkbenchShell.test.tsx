// Core regression: shell composition, degraded availability, drafts and submission binding.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initialWorkbenchState } from "../../state/workbench-store";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

const detailedFailure = {
  status: 503,
  code: "runtime_request_failed",
  message: "Cata Local Backend could not start the Turn.",
  action: "Reconnect Cata Local Backend and retry.",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "TURN_START_IO",
    rawMessage: "The runtime channel closed.",
    rawAction: "Restart the runtime process.",
  },
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WorkbenchShell core orchestration", () => {
  it("keeps the composer draft through manual recovery and exposes its backend impact", () => {
    const onRecover = vi.fn(async () => undefined);
    const state = { ...initialWorkbenchState(), ...readyModelState, rootState: "ready" as const };
    const props = shellBindings(state, true, {});
    const view = render(<WorkbenchShell {...props} draftThread onRecover={onRecover} recovery={{ phase: "idle", revision: 0, message: null }} />);
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "keep my draft" } });
    view.rerender(<WorkbenchShell {...shellBindings({ ...state, rootState: "degraded" }, true, {})} draftThread onRecover={onRecover} recovery={{ phase: "failed", revision: 1, message: "恢复失败" }} />);
    expect(screen.getByText(/中断其他正在运行的后台任务/)).toBeVisible();
    expect(screen.getByLabelText("发送消息")).toBe(input);
    expect(input).toHaveValue("keep my draft");
    fireEvent.click(screen.getByRole("button", { name: "恢复本地服务" }));
    expect(onRecover).toHaveBeenCalledOnce();
    view.rerender(<WorkbenchShell {...props} draftThread onRecover={onRecover} recovery={{ phase: "recovering", revision: 2, message: null }} />);
    expect(screen.getByRole("button", { name: "正在恢复…" })).toBeDisabled();
    expect(input).toBeDisabled();
    view.rerender(<WorkbenchShell {...props} draftThread onRecover={onRecover} recovery={{ phase: "recovered", revision: 2, message: null }} />);
    expect(screen.getByLabelText("发送消息")).toBe(input);
    expect(input).toHaveValue("keep my draft");
    expect(input).toBeEnabled();
    expect(screen.getByText(/服务恢复不会重新执行原任务/)).toBeVisible();
  });

  it("summarizes recovered data without paths and remembers the exact dismissed recovery", () => {
    const recoveryState = (path: string) => ({
      ...initialWorkbenchState(),
      rootState: "ready" as const,
      dataHealth: {
        backupLocation: null,
        quarantine: [],
        databases: [
          {
            domain: "meeting",
            version: 5,
            status: "rebuilt" as const,
            reason: `数据无法读取，原数据已完整保留在 ${path}`,
          },
        ],
      },
    });
    const firstPath = "/customer/.quarantined-data/meeting-first";
    const rendered = render(
      <WorkbenchShell
        {...shellBindings(recoveryState(firstPath), false, {})}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("会议的旧内容无法读取");
    expect(screen.getByRole("alert")).not.toHaveTextContent(firstPath);
    expect(screen.getByRole("button", { name: "查看详情" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭数据隔离提示" }));
    expect(
      screen.queryByText("会议的旧内容无法读取", { exact: false }),
    ).not.toBeInTheDocument();

    rendered.unmount();
    render(
      <WorkbenchShell
        {...shellBindings(recoveryState(firstPath), false, {})}
      />,
    );
    expect(
      screen.queryByText("会议的旧内容无法读取", { exact: false }),
    ).not.toBeInTheDocument();

    cleanup();
    render(
      <WorkbenchShell
        {...shellBindings(
          recoveryState("/customer/.quarantined-data/meeting-second"),
          false,
          {},
        )}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("会议的旧内容无法读取");
  });

  it("renders the exact shell failure with its action and diagnostic", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            failure: detailedFailure,
            rootState: "ready",
          },
          false,
          {},
        )}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Cata 请求失败，请重试。");
    expect(alert).toHaveTextContent("请检查当前状态后重试。");
    expect(alert).not.toHaveTextContent(detailedFailure.action!);
    expect(alert).not.toHaveTextContent("TURN_START_IO");
    expect(alert).not.toHaveTextContent("The runtime channel closed.");
    expect(screen.getByText("TURN_START_IO")).not.toBeVisible();
  });

  it("returns current-Composer failures to the matching station item and clears them on success", async () => {
    const inspect = vi.fn<
      () => Promise<null | {
        name: string;
        path: string;
        kind: "file";
      }>
    >(async () => null);
    vi.stubGlobal("catalystDesktop", { inspectTurnAttachment: inspect });
    const state = {
      ...initialWorkbenchState(),
      ...readyModelState,
      rootState: "ready" as const,
      transferStation: {
        ...initialWorkbenchState().transferStation,
        loadStatus: "ready" as const,
        items: [
          {
            id: "ready-file",
            sourceKind: "file" as const,
            title: "报告.pdf",
            status: "ready" as const,
            error: null,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      },
    };
    const resolveStationItem = vi.fn(async () => ({
      kind: "attachment" as const,
      path: "/absolute/report.pdf",
    }));
    render(
      <WorkbenchShell
        {...shellBindings(state, true, {
          transferStation: { resolve: resolveStationItem },
        })}
        draftThread
      />,
    );
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;

    fireEvent.drop(form, { dataTransfer: stationTransfer("ready-file") });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "无法读取这个文件，请确认文件仍然可用后重试。",
    );
    expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();

    inspect.mockResolvedValue({
      name: "报告.pdf",
      path: "/absolute/report.pdf",
      kind: "file",
    });
    fireEvent.drop(form, { dataTransfer: stationTransfer("ready-file") });
    expect(await screen.findByTitle("报告.pdf")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/请调整当前对话后重新拖入/)).toBeNull();
    });
    // Composer recovery must leave the task's file panel accessible. The library
    // now lives inside this panel rather than a standalone navigation button.
    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    expect(screen.getByRole("tab", { name: /资料库/ })).toBeVisible();
  });

  it("stays a thin composition boundary", () => {
    const source = readFileSync(
      resolve(process.cwd(), "src/features/shell/WorkbenchShell.tsx"),
      "utf8",
    );

    for (const implementationDetail of [
      "navStack",
      "railResizeCleanup",
      "updateInstallDeferred",
      "<ConversationWorkspace",
      "<IntegrationsPage",
    ]) {
      expect(source).not.toContain(implementationDetail);
    }
  });

  it("refreshes artifacts when an in-progress turn produces a completed result", async () => {
    const onListArtifacts = vi.fn(async () => ({ data: [] }));
    const actions = { conversation: { listArtifacts: onListArtifacts } };
    const state = {
      ...initialWorkbenchState(),
      ...readyModelState,
      rootState: "ready" as const,
      threads: {
        "thread-artifact": {
          id: "thread-artifact",
          name: null,
          preview: "artifact refresh",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/work",
          turns: [
            {
              id: "turn-artifact",
              state: "inProgress" as const,
              items: [],
            },
          ],
        },
      },
      threadOrder: ["thread-artifact"],
      activeThreadId: "thread-artifact",
    };
    const view = render(
      <WorkbenchShell {...shellBindings(state, false, actions)} />,
    );

    await waitFor(() => expect(onListArtifacts).toHaveBeenCalledTimes(1));

    view.rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...state,
            threads: {
              "thread-artifact": {
                ...state.threads["thread-artifact"],
                turns: [
                  {
                    id: "turn-artifact",
                    state: "inProgress",
                    items: [
                      {
                        id: "render-result",
                        kind: "dynamicToolCall",
                        state: "completed",
                        toolName: "render_document",
                        resultAvailable: true,
                        savedPath: "D:/work/report.docx",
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

    await waitFor(() => expect(onListArtifacts).toHaveBeenCalledTimes(2));
  });

  it("places the update tag above the account and dispatches the updater check", () => {
    const onCheckDesktopUpdate = vi.fn();
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            desktopUpdate: {
              state: "available",
              version: "0.1.4",
            },
          },
          false,
          { shell: { checkDesktopUpdate: onCheckDesktopUpdate } },
        )}
      />,
    );
    const tag = screen.getByRole("button", { name: "更新" });
    fireEvent.click(tag);
    expect(onCheckDesktopUpdate).toHaveBeenCalledOnce();
    const account = container.querySelector(".rail-account");
    expect(tag.compareDocumentPosition(account!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("asks Main for authoritative readiness even when a visible turn is active", () => {
    const onPrepareDesktopUpdateInstall = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            desktopUpdate: {
              state: "ready",
              version: "0.1.4",
            },
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "active",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/work",
                turns: [{ id: "turn-1", state: "inProgress", items: [] }],
              },
            },
            threadOrder: ["thread-1"],
            activeThreadId: "thread-1",
          },
          false,
          {
            shell: {
              requestDesktopUpdateInstall: onPrepareDesktopUpdateInstall,
            },
          },
        )}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重启更新" }));
    expect(onPrepareDesktopUpdateInstall).toHaveBeenCalledOnce();
  });

  it("freezes creation of new tasks only after Main enters installation", () => {
    const onNewThread = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            desktopUpdate: {
              state: "installing",
              version: "0.1.4",
            },
          },
          true,
          {
            conversation: { newThread: onNewThread },
            shell: {
              requestDesktopUpdateInstall: vi.fn(
                () => new Promise(() => undefined),
              ),
            },
          },
        )}
        draftThread
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^新建任务$/ }));

    expect(onNewThread).not.toHaveBeenCalled();
  });

  it("queues running follow-ups, guides explicitly, and starts the next item after completion", async () => {
    const onSend = vi.fn(async () => undefined);
    const onGuideFollowUp = vi.fn(async () => undefined);
    const onStartFollowUp = vi.fn(async () => undefined);
    const actions = {
      conversation: {
        guideFollowUp: onGuideFollowUp,
        send: onSend,
        startFollowUp: onStartFollowUp,
      },
    };
    const runningState = {
      ...initialWorkbenchState(),
      ...readyModelState,
      activeThreadId: "thread-1",
      rootState: "ready" as const,
      threadOrder: ["thread-1"],
      threads: {
        "thread-1": {
          id: "thread-1",
          name: null,
          preview: "running",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "/workspace",
          turns: [{ id: "turn-1", state: "inProgress" as const, items: [] }],
        },
      },
    };
    const view = render(
      <WorkbenchShell {...shellBindings(runningState, false, actions)} />,
    );

    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "先改结论" },
    });
    fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
    expect(await screen.findByText("先改结论")).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "引导：先改结论" }));
    await waitFor(() =>
      expect(onGuideFollowUp).toHaveBeenCalledWith(
        "thread-1",
        "turn-1",
        expect.objectContaining({ prompt: "先改结论" }),
      ),
    );
    expect(screen.getByTestId("optimistic-user-message")).toHaveTextContent(
      "先改结论",
    );
    expect(
      screen.queryByRole("button", { name: "引导：先改结论" }),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "再补数据" },
    });
    fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
    view.rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...runningState,
            threads: {
              "thread-1": {
                ...runningState.threads["thread-1"],
                turns: [{ id: "turn-1", state: "completed", items: [] }],
              },
            },
          },
          false,
          actions,
        )}
      />,
    );
    await waitFor(() =>
      expect(onStartFollowUp).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({ prompt: "再补数据" }),
      ),
    );
  });

  it("binds a generated image to the composer through the explicit text-edit action", async () => {
    const onSend = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", {
      inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
        height: 512,
        modifiedAtMs: 10,
        name: "generated.png",
        path,
        previewUrl: "data:image/png;base64,dGh1bWI=",
        width: 512,
      })),
      inspectTurnAttachment: vi.fn(async (path: string) => ({
        kind: "image" as const,
        name: "generated.png",
        path,
        previewUrl: "data:image/png;base64,cG5n",
      })),
    });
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
                preview: "image",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "completed",
                    items: [
                      {
                        id: "image-1",
                        kind: "imageGeneration",
                        state: "completed",
                        text: "湖泊",
                        savedPath: "/generated/generated.png",
                      },
                      {
                        id: "agent-1",
                        kind: "agentMessage",
                        state: "completed",
                        text: "完成。\n\n![湖泊](generated.png)",
                      },
                    ],
                  },
                ],
              },
            },
          },
          false,
          { conversation: { send: onSend } },
        )}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "保留这段草稿" } });

    fireEvent.click(await screen.findByRole("button", { name: "编辑这张图" }));

    expect(input).toHaveValue("保留这段草稿");
    expect(
      await screen.findByLabelText("正在编辑这张图：generated.png"),
    ).toBeVisible();
    await waitFor(() => expect(input).toHaveFocus());
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps historical message actions hidden when rerun authority is supplied", () => {
    const onHistoricalRerun = vi.fn(async () => undefined);
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            activeThreadId: "thread-1",
            threadOrder: ["thread-1"],
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "original",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "completed",
                    items: [
                      {
                        id: "user-1",
                        kind: "userMessage",
                        state: "completed",
                        text: "original",
                      },
                    ],
                  },
                ],
              },
            },
          },
          false,
          { conversation: { historicalRerun: onHistoricalRerun } },
        )}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "编辑并重新执行" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "从此处重新执行" }),
    ).not.toBeInTheDocument();
  });

  it("explains that a failed historical rerun retained its fork", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            failure: { ...detailedFailure, code: "turn_start_failed" },
            historyRerunBySource: {
              source: {
                failure: { ...detailedFailure, code: "turn_start_failed" },
                forkThreadId: "fork-id",
                phase: "starting",
              },
            },
            rootState: "ready",
          },
          false,
          {},
        )}
      />,
    );

    expect(screen.getByText(/副本已保留/)).toHaveTextContent("fork-id");
  });

  it("keeps fork progress visible and blocks conflicting controls until start settles", () => {
    const actions = {
      conversation: { historicalRerun: vi.fn(async () => undefined) },
    };
    const fork = {
      id: "fork-id",
      name: null,
      preview: "before",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [
        {
          id: "turn-1",
          state: "completed" as const,
          items: [
            {
              id: "user-1",
              kind: "userMessage" as const,
              state: "completed" as const,
              text: "before",
            },
          ],
        },
      ],
    };
    const baseState = {
      ...initialWorkbenchState(),
      ...readyModelState,
      rootState: "ready" as const,
      activeThreadId: "fork-id",
      threadOrder: ["fork-id"],
      threads: { "fork-id": fork },
    };
    const { rerender } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            historyRerunBySource: {
              source: { phase: "reading", forkThreadId: "fork-id" },
            },
          },
          false,
          actions,
        )}
      />,
    );

    expect(
      screen.getByRole("status", { name: "历史重新执行进度" }),
    ).toHaveTextContent("正在读取副本历史");
    expect(screen.getByLabelText("发送消息")).toBeDisabled();
    expect(screen.getByRole("button", { name: "压缩上下文" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "编辑并重新执行" }),
    ).not.toBeInTheDocument();

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            historyRerunBySource: {
              source: { phase: "resetting", forkThreadId: "fork-id" },
            },
          },
          false,
          actions,
        )}
      />,
    );
    expect(
      screen.getByRole("status", { name: "历史重新执行进度" }),
    ).toHaveTextContent("正在重置副本历史");

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            historyRerunBySource: {
              source: { phase: "starting", forkThreadId: "fork-id" },
            },
          },
          false,
          actions,
        )}
      />,
    );
    expect(
      screen.getByRole("status", { name: "历史重新执行进度" }),
    ).toHaveTextContent("正在发送编辑后的消息");

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...baseState,
            failure: { ...detailedFailure, code: "turn_start_failed" },
            historyRerunBySource: {
              source: {
                phase: "starting",
                forkThreadId: "fork-id",
                failure: { ...detailedFailure, code: "turn_start_failed" },
              },
            },
          },
          false,
          actions,
        )}
      />,
    );
    expect(
      screen.queryByRole("status", { name: "历史重新执行进度" }),
    ).toBeNull();
    expect(screen.getByLabelText("发送消息")).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "编辑并重新执行" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/副本已保留/)).toHaveTextContent("fork-id");
  });

  it("leaves a different active source interactive during another source rerun", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            activeThreadId: "other",
            threadOrder: ["other"],
            threads: {
              other: {
                id: "other",
                name: null,
                preview: "other prompt",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [
                  {
                    id: "other-turn",
                    state: "completed",
                    items: [
                      {
                        id: "other-user",
                        kind: "userMessage",
                        state: "completed",
                        text: "other prompt",
                      },
                    ],
                  },
                ],
              },
            },
            historyRerunBySource: {
              source: { phase: "resetting", forkThreadId: "source-fork" },
            },
          },
          false,
          { conversation: { historicalRerun: vi.fn(async () => undefined) } },
        )}
      />,
    );

    expect(
      screen.queryByRole("status", { name: "历史重新执行进度" }),
    ).toBeNull();
    expect(screen.getByLabelText("发送消息")).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "编辑并重新执行" }),
    ).not.toBeInTheDocument();
  });

  it("protects both source and fork navigation mutations while unrelated threads remain enabled", () => {
    const makeThread = (id: string) => ({
      id,
      name: null,
      preview: `${id} preview`,
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [],
    });
    const actions = {};
    const baseState = {
      ...initialWorkbenchState(),
      rootState: "ready" as const,
      threadOrder: ["source", "fork-id", "unrelated"],
      threads: {
        source: makeThread("source"),
        "fork-id": makeThread("fork-id"),
        unrelated: makeThread("unrelated"),
      },
      historyRerunBySource: {
        source: { phase: "reading" as const, forkThreadId: "fork-id" },
      },
    };
    const { rerender } = render(
      <WorkbenchShell
        {...shellBindings(
          { ...baseState, activeThreadId: "source" },
          false,
          actions,
        )}
      />,
    );

    expect(
      within(
        screen.getByRole("treeitem", { name: "source preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeDisabled();
    expect(
      within(
        screen.getByRole("treeitem", { name: "fork-id preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeDisabled();
    expect(
      within(
        screen.getByRole("treeitem", { name: "unrelated preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeEnabled();

    rerender(
      <WorkbenchShell
        {...shellBindings(
          { ...baseState, activeThreadId: "fork-id" },
          false,
          actions,
        )}
      />,
    );
    expect(
      within(
        screen.getByRole("treeitem", { name: "source preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeDisabled();
    expect(
      within(
        screen.getByRole("treeitem", { name: "fork-id preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeDisabled();
    expect(
      within(
        screen.getByRole("treeitem", { name: "unrelated preview" }),
      ).getByRole("button", { name: "对话操作" }),
    ).toBeEnabled();
  });

  it("keeps the desktop layout visible while runtime is degraded", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          { ...initialWorkbenchState(), rootState: "degraded" },
          false,
          {},
        )}
      />,
    );

    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();
    expect(screen.getByText("Cata 本地服务暂时不可用")).toBeVisible();
    expect(screen.getByLabelText("发送消息")).toBeDisabled();
  });

  it("labels account-service degradation as owner-scoped local history and disables mutations", () => {
    const historical = {
      id: "thread-a",
      name: "thread-a",
      preview: "historical preview",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [],
    };
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "degraded",
            account: {
              authenticated: true,
              access: "active",
              accountEpoch: 3,
              authoritySource: "lastKnownGood",
              accountId: "account-a",
              capabilities: [],
            },
            activeThreadId: historical.id,
            threadOrder: [historical.id],
            threads: { [historical.id]: historical },
          },
          false,
          {},
        )}
      />,
    );

    expect(screen.getByText("账号服务暂时不可用")).toBeVisible();
    expect(screen.getByText(/仅可查看此账号的本地历史/)).toBeVisible();
    expect(screen.getByRole("button", { name: "新建任务" })).toBeDisabled();
    expect(screen.getByLabelText("发送消息")).toBeDisabled();
    expect(
      within(screen.getByRole("treeitem", { name: /thread-a/ })).getByRole(
        "button",
        { name: "对话操作" },
      ),
    ).toBeDisabled();
  });

  it("renders a stable command error without exposing a raw response", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            failure: detailedFailure,
            rootState: "ready",
          },
          false,
          {},
        )}
      />,
    );

    const error = screen.getByRole("alert");
    expect(error).toHaveAttribute("data-error-code", "runtime_request_failed");
    expect(error).toHaveTextContent("Cata 请求失败，请重试");
  });

  it("explains that a private Skill catalog failure does not block other work", () => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            failure: {
              ...detailedFailure,
              code: "capability_catalog_unavailable",
            },
            rootState: "ready",
          },
          false,
          {},
        )}
      />,
    );

    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("私有技能列表暂时不可用，其他功能仍可使用");
  });

  it("keeps a new local draft interactive and shows an optimistic user message", () => {
    const send = vi.fn(() => new Promise<void>(() => undefined));
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          { conversation: { send: send } },
        )}
        draftThread
      />,
    );
    const input = screen.getByLabelText("发送消息");
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: "optimistic prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(screen.getByTestId("optimistic-user-message")).toHaveTextContent(
      "optimistic prompt",
    );
    expect(screen.getByTestId("optimistic-user-message")).not.toHaveTextContent(
      "正在发送",
    );
    expect(screen.getByRole("region", { name: "工作过程" })).toHaveTextContent(
      "正在思考",
    );
    expect(screen.getByLabelText("已处理 0 秒")).toBeVisible();
    expect(input).toHaveValue("");
  });

  it("keeps the visible optimistic message after command acceptance until the authoritative item arrives", async () => {
    let accept!: () => void;
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const actions = { conversation: { send: send } };
    const { rerender } = render(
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
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "paint before RPC" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByTestId("optimistic-user-message")).toBeVisible();

    accept();
    await Promise.resolve();
    expect(screen.getByTestId("optimistic-user-message")).toBeVisible();

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            rootState: "ready",
            activeThreadId: "thread-1",
            threadOrder: ["thread-1"],
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "paint before RPC",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "inProgress",
                    items: [
                      {
                        id: "item-1",
                        kind: "userMessage",
                        state: "completed",
                        text: "paint before RPC",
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
    expect(
      screen.queryByTestId("optimistic-user-message"),
    ).not.toBeInTheDocument();
    expect(
      screen
        .getAllByText("paint before RPC")
        .some((node) => node.matches(".message p")),
    ).toBe(true);
  });

  it("removes the optimistic card when a new authoritative user item normalizes the text", () => {
    const actions = {
      conversation: { send: vi.fn(() => new Promise<void>(() => undefined)) },
    };
    const { rerender } = render(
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
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "这是啥?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByTestId("optimistic-user-message")).toBeVisible();

    rerender(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            activeThreadId: "thread-1",
            threadOrder: ["thread-1"],
            threads: {
              "thread-1": {
                id: "thread-1",
                name: null,
                preview: "这是啥？",
                ephemeral: false,
                modelProvider: "catalyst",
                cwd: "D:/workspace",
                turns: [
                  {
                    id: "turn-1",
                    state: "inProgress",
                    items: [
                      {
                        id: "authoritative-user",
                        kind: "userMessage",
                        state: "completed",
                        text: "这是啥？",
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

    expect(
      screen.queryByTestId("optimistic-user-message"),
    ).not.toBeInTheDocument();
    expect(
      screen
        .getAllByText("这是啥？")
        .some((node) => node.matches(".message p")),
    ).toBe(true);
  });

  it("does not carry an optimistic message into another new conversation", () => {
    const newThread = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          true,
          {
            conversation: {
              newThread: newThread,
              send: vi.fn(() => new Promise<void>(() => undefined)),
            },
          },
        )}
        draftThread
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, {
      target: { value: "belongs to the first draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByTestId("optimistic-user-message")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^新建任务$/ }));

    expect(newThread).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByTestId("optimistic-user-message"),
    ).not.toBeInTheDocument();
  });
});

function stationTransfer(itemId: string): DataTransfer {
  const values = new Map<string, string>();
  const dataTransfer = {
    effectAllowed: "uninitialized",
    files: [],
    get types() {
      return [...values.keys()];
    },
    getData: (type: string) => values.get(type) ?? "",
    setData: (type: string, value: string) => {
      values.set(type, value);
    },
  } as unknown as DataTransfer;
  writeTransferStationItem(dataTransfer, itemId);
  return dataTransfer;
}

it("shares into another conversation draft while preserving both conversations and never sending a turn", async () => {
  const original = window.catalystDesktop;
  const shareInbox = {
    list: vi.fn(async () => [{ id: "share", title: "微信讨论", files: [{ name: "微信讨论.txt", size: 81 }], imported: true }]),
    attachments: vi.fn(async () => [{ name: "微信讨论.txt", path: "/fixture/微信讨论.txt", kind: "file" as const }]),
    acknowledge: vi.fn(async () => {}), reveal: vi.fn(async () => {}), settings: vi.fn(async () => {}), onChange: vi.fn(() => () => {}),
  };
  window.catalystDesktop = { ...original, shareInbox };
  try {
    const thread = (id: string, name: string) => ({ id, name, preview: "", ephemeral: false, modelProvider: "catalyst", cwd: "/fixture", turns: [] });
    const state = { ...initialWorkbenchState(), ...readyModelState, rootState: "ready" as const, threadOrder: ["one", "two"], threads: { one: thread("one", "第一段讨论"), two: thread("two", "客户回访") } };
    const selectThread = vi.fn();
    const newThread = vi.fn();
    const send = vi.fn();
    const props = (id: string) => shellBindings({ ...state, activeThreadId: id }, false, { conversation: { selectThread, newThread, send } });
    const view = render(<WorkbenchShell {...props("one")} />);
    fireEvent.change(screen.getByLabelText("发送消息"), { target: { value: "第一段讨论的草稿" } });
    view.rerender(<WorkbenchShell {...props("two")} />);
    fireEvent.change(screen.getByLabelText("发送消息"), { target: { value: "客户回访的原有草稿" } });
    view.rerender(<WorkbenchShell {...props("one")} />);
    fireEvent(window, new Event("cata:open-share-inbox"));
    fireEvent.click(await screen.findByRole("button", { name: "选择目标对话" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "客户回访" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "加入所选对话" }));
    await waitFor(() => expect(shareInbox.acknowledge).toHaveBeenCalledWith("share"));
    expect(selectThread).toHaveBeenCalledWith("two");
    expect(newThread).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    view.rerender(<WorkbenchShell {...props("two")} />);
    expect(screen.getByLabelText("发送消息")).toHaveValue("客户回访的原有草稿");
    expect(screen.getByRole("button", { name: "移除 微信讨论.txt" })).toBeInTheDocument();
    view.rerender(<WorkbenchShell {...props("one")} />);
    expect(screen.getByLabelText("发送消息")).toHaveValue("第一段讨论的草稿");
    expect(screen.queryByRole("button", { name: "移除 微信讨论.txt" })).not.toBeInTheDocument();
    view.unmount();
  } finally { window.catalystDesktop = original; }
});
