// Core regression: conversation pane interaction and command forwarding.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/MainConversationPane.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import {
  MainConversationPane,
  type MainConversationPaneProps,
} from "./MainConversationPane";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileSearchMatchResource } from "../../local-backend/contracts";
import {
  initialWorkbenchState,
  type WorkbenchState,
} from "../../state/workbench-store";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("MainConversationPane", () => {
  it("dismisses the original store failure instead of only hiding its localized notice", () => {
    stubDesktop();
    const failure = {
      code: "runtime_request_failed", message: "Failed", action: "Retry",
      status: 502, retryable: true, diagnostic: null,
    };
    const props = paneProps({ ...conversationState(), failure });
    const dismissFailure = vi.fn();
    props.shell.actions.dismissFailure = dismissFailure;
    const view = render(<MainConversationPane {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "关闭错误信息" }));
    expect(dismissFailure).toHaveBeenCalledWith(failure);
    expect(dismissFailure.mock.calls[0][0]).toBe(failure);
    view.rerender(<MainConversationPane {...props} shell={{
      ...props.shell, state: { ...props.shell.state, failure: null },
    }} workspaceRevision={props.workspaceRevision + 1} />);
    expect(screen.queryByText(/请求失败，请重试。/)).not.toBeInTheDocument();
    const newerFailure = { ...failure };
    view.rerender(<MainConversationPane {...props} shell={{
      ...props.shell, state: { ...props.shell.state, failure: newerFailure },
    }} />);
    expect(screen.getByText(/请求失败，请重试。/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭错误信息" }));
    expect(dismissFailure.mock.calls[1][0]).toBe(newerFailure);
  });

  it("shows actionable guidance when the local service is degraded", () => {
    stubDesktop();
    const state: WorkbenchState = {
      ...conversationState(),
      rootState: "degraded",
    };
    const view = render(<MainConversationPane {...paneProps(state)} />);

    expect(screen.getByText("Cata 本地服务暂时不可用")).toBeVisible();
    expect(
      screen.getByText(
        /请使用“恢复本地服务”；上次任务结果仍需核验/,
      ),
    ).toBeVisible();

    view.rerender(
      <MainConversationPane {...paneProps({ ...state, rootState: "ready" })} />,
    );

    expect(
      screen.queryByText("Cata 本地服务暂时不可用"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        /请使用“恢复本地服务”；上次任务结果仍需核验/,
      ),
    ).not.toBeInTheDocument();
  });

  it("keeps account recovery guidance when using last-known-good authority", () => {
    stubDesktop();
    const state = conversationState();
    render(
      <MainConversationPane
        {...paneProps({
          ...state,
          rootState: "degraded",
          account: { ...state.account, authoritySource: "lastKnownGood" },
        })}
      />,
    );

    expect(screen.getByText("账号服务暂时不可用")).toBeVisible();
    expect(
      screen.getByText(
        /当前仅可查看此账号的本地历史，恢复连接后需重启以继续操作/,
      ),
    ).toBeVisible();
    expect(
      screen.queryByText("Cata 本地服务暂时不可用"),
    ).not.toBeInTheDocument();
  });

  it("shows the active thread model instead of the new-task default", () => {
    stubDesktop();
    const state: WorkbenchState = {
      ...conversationState(),
      catalogStatus: "ready",
      selectedModelId: "deepseek/deepseek-v4-flash-vision-exp",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-flash-vision-exp",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [
              {
                id: "deepseek/deepseek-v4-flash-vision-exp",
                displayName: "Multimodal Flash",
                reserved: false,
              },
            ],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [
              {
                id: "qwen/qwen3.8-max",
                displayName: "Multimodal Ultra",
                reserved: false,
              },
            ],
          },
        ],
        searchServices: [],
      },
      activeThreadId: "thread-ultra",
      threadOrder: ["thread-ultra"],
      threads: {
        "thread-ultra": {
          id: "thread-ultra",
          name: "Ultra task",
          preview: "",
          ephemeral: false,
          modelProvider: "catalyst",
          model: "qwen/qwen3.8-max",
          cwd: "D:/work/alpha",
          turns: [],
        },
      },
    };

    render(<MainConversationPane {...paneProps(state)} draftThread={false} />);

    expect(
      screen.getByRole("button", { name: "当前模型：多模态 Ultra" }),
    ).toBeVisible();
  });

  it("disables the composer while the active thread changes primary workspace", () => {
    stubDesktop();
    const state: WorkbenchState = {
      ...conversationState(),
      ...readyModelState,
      activeThreadId: "thread-1",
      draftPlacement: null,
      placementMovingThreadIds: { "thread-1": true },
      threadOrder: ["thread-1"],
      threads: {
        "thread-1": {
          id: "thread-1",
          name: "Existing task",
          preview: "hello",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/old-workspace",
          turns: [],
        },
      },
    };

    const view = render(
      <MainConversationPane {...paneProps(state)} draftThread={false} />,
    );

    expect(screen.getByRole("textbox", { name: "发送消息" })).toBeDisabled();
    expect(screen.getByText("正在切换主工作区")).toBeVisible();

    view.rerender(
      <MainConversationPane
        {...paneProps({
          ...state,
          placementMovingThreadIds: { "another-thread": true },
        })}
        draftThread={false}
      />,
    );
    expect(screen.getByRole("textbox", { name: "发送消息" })).toBeEnabled();
    expect(screen.queryByText("正在切换主工作区")).not.toBeInTheDocument();
  });

  it("forwards the global station resolver to its Composer", async () => {
    stubDesktop();
    const onResult = vi.fn();
    const resolve = vi.fn(async () => ({
      kind: "quote" as const,
      title: "关注企业",
      text: "企业动态摘要",
    }));
    render(
      <MainConversationPane
        {...paneProps({
          ...conversationState(),
          ...readyModelState,
        })}
        onResolveTransferStationItem={resolve}
        onTransferStationItemResult={onResult}
      />,
    );

    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("main-item") });

    expect(await screen.findByText("企业动态摘要")).toBeInTheDocument();
    expect(resolve).toHaveBeenCalledWith("main-item");
    expect(onResult).toHaveBeenCalledWith("main-item", null);
  });

  it("opens file search results in an auxiliary preview tab", async () => {
    stubDesktop();
    const state = conversationState();
    const file = fileSearchMatch("file", "docs/README.md");
    render(
      <MainConversationPane
        {...paneProps(state)}
        workspace={{
          ...paneProps(state).workspace,
          actions: {
            ...paneProps(state).workspace.actions,
            searchFiles: vi.fn(async () => ({
              query: "readme",
              matches: [file],
            })),
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    await openFileSearch("readme");
    fireEvent.click(
      await screen.findByRole("option", {
        name: "文件 docs/README.md",
      }),
    );

    expect(screen.getByRole("tab", { name: "README.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("preview body")).toBeVisible();
    expect(
      screen.getByRole("complementary", { name: "辅助面板" }),
    ).toBeVisible();
    expect(screen.getByRole("complementary", { name: "文件树" })).toBeVisible();
  });

  it("does not turn directory search results into preview tabs", async () => {
    stubDesktop();
    const state = conversationState();
    const directory = fileSearchMatch("directory", "docs");
    render(
      <MainConversationPane
        {...paneProps(state)}
        workspace={{
          ...paneProps(state).workspace,
          actions: {
            ...paneProps(state).workspace.actions,
            searchFiles: vi.fn(async () => ({
              query: "docs",
              matches: [directory],
            })),
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    await openFileSearch("docs");
    fireEvent.click(
      await screen.findByRole("option", {
        name: "文件夹 docs",
      }),
    );

    expect(
      screen.queryByRole("complementary", { name: "辅助面板" }),
    ).not.toBeInTheDocument();
  });

  it("brings an already-open browser overlay forward on every auto-open", () => {
    vi.stubGlobal("innerWidth", 800);
    const browserActivityListeners: Array<
      (activity: {
        action: string;
        ownerSession?: string;
        session: string;
        source?: string;
      }) => void
    > = [];
    stubDesktop((listener) => browserActivityListeners.push(listener));
    const state: WorkbenchState = {
      ...conversationState(),
      ...readyModelState,
      activeThreadId: "thread-1",
      threadOrder: ["thread-1"],
      threads: {
        "thread-1": {
          id: "thread-1",
          name: "Existing task",
          preview: "",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/work/alpha",
          turns: [],
        },
      },
    };
    render(<MainConversationPane {...paneProps(state)} draftThread={false} />);
    const autoOpen = () => {
      const activity = {
        action: "navigate",
        ownerSession: "catalyst-agent-browser:thread-1",
        session: "catalyst-agent-browser:thread-1",
        source: "agent",
      };
      act(() => {
        browserActivityListeners.forEach((listener) => listener(activity));
      });
    };

    autoOpen();
    expect(screen.getByTestId("auxiliary-overlay")).not.toHaveClass(
      "is-obscured",
    );
    expect(screen.getByTestId("explorer-overlay")).toHaveClass("is-obscured");

    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    fireEvent.click(screen.getByRole("button", { name: "切换文件树" }));
    expect(screen.getByTestId("auxiliary-overlay")).toHaveClass("is-obscured");

    autoOpen();
    expect(screen.getByTestId("auxiliary-overlay")).not.toHaveClass(
      "is-obscured",
    );
    expect(screen.getByTestId("explorer-overlay")).toHaveClass("is-obscured");
  });
});

async function openFileSearch(query: string) {
  fireEvent.click(screen.getByRole("button", { name: "搜索文件" }));
  fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
    target: { value: query },
  });
}

function paneProps(state: WorkbenchState): MainConversationPaneProps {
  const bindings = shellBindings(state, true);
  return {
    conversation: bindings.conversation,
    workspace: bindings.workspace,
    shell: bindings.shell,
    settings: bindings.settings,
    pptProModels: [],
    pptProModel: bindings.pptPro.state.model,
    onResolveTransferStationItem: bindings.transferStation.actions.resolve,
    active: true,
    draftThread: true,
    installFrozen: false,
    onActivityChange: vi.fn(),
    onOpenMeeting: vi.fn(),
    onOpenPptPro: vi.fn(),
    onOpenProviderSettings: vi.fn(),
    onOptimisticSubmissionClear: vi.fn(),
    openArtifactPath: vi.fn(),
    optimisticSubmission: null,
    workspaceRevision: 0,
  };
}

function conversationState(): WorkbenchState {
  return {
    ...initialWorkbenchState(),
    activeProjectId: null,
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
  };
}

function fileSearchMatch(
  kind: FileSearchMatchResource["kind"],
  relativePath: string,
): FileSearchMatchResource {
  const name = relativePath.split("/").at(-1) ?? relativePath;
  return {
    rootKey: "project:project-1",
    relativePath,
    name,
    kind,
    score: 100,
    indices: Array.from({ length: name.length }, (_, index) => index),
  };
}

function stubDesktop(
  onBrowserActivity?: (
    listener: (activity: {
      action: string;
      ownerSession?: string;
      session: string;
      source?: string;
    }) => void,
  ) => void,
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    },
  );
  vi.stubGlobal("catalystDesktop", {
    browserHost: {
      back: vi.fn(async () => undefined),
      forward: vi.fn(async () => undefined),
      hide: vi.fn(async () => undefined),
      onActivity: vi.fn((listener) => {
        onBrowserActivity?.(listener);
        return () => undefined;
      }),
      open: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      setZoom: vi.fn(async () => undefined),
      show: vi.fn(async () => ({ connected: false })),
      status: vi.fn(async () => ({ connected: false })),
      tabs: vi.fn(async () => ({ connected: false })),
    },
    readFileBytes: vi.fn(async () => ({
      status: "ok" as const,
      name: "README.md",
      mimeType: "text/markdown",
      base64: "cHJldmlldyBib2R5",
    })),
    readWorkspaceFileBytes: vi.fn(async () => ({
      status: "ok" as const,
      name: "README.md",
      mimeType: "text/markdown",
      base64: "cHJldmlldyBib2R5",
    })),
  });
}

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
