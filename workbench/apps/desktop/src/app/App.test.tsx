// Boundary: Workbench Renderer application-assembly tests; verifies UI state follows Local Backend projections.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AccountLoginV2Request,
  AccountPasswordResetStartRequest,
  AccountRegisterStartRequest,
  DesktopLocalBackendBootstrap,
} from "../local-backend/contracts";
import {
  App,
  initialDraftThread,
  sendConnectedTurn,
  type WorkbenchSession,
} from "./App";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { shutdownLocalBackend } from "../platform/desktop-bootstrap";
import { LocalApiError } from "../local-backend/local-api-client";
import { createWorkbenchStore } from "../state/workbench-store";

const selectedChannelBinding = vi.hoisted(() => vi.fn());
const workbenchShellBinding = vi.hoisted(() => vi.fn());
const selectedChannelConversationBinding = vi.hoisted(() => vi.fn());
const recordFailure = vi.hoisted(() => vi.fn());

vi.mock("../platform/error-diagnostics", () => ({
  recordFailure,
  recordFailureHandler: (operation: string) => (error: unknown) => {
    recordFailure(operation, error);
  },
}));

vi.mock("../features/account/AccountGate", () => ({
  AccountGate: ({
    onLoginV2,
    onPasswordResetStart,
    onRegisterStart,
  }: {
    onLoginV2: (request: AccountLoginV2Request) => Promise<void>;
    onPasswordResetStart: (request: AccountPasswordResetStartRequest) => Promise<void>;
    onRegisterStart: (request: AccountRegisterStartRequest) => Promise<void>;
  }) => (
    <div>
      <button onClick={() => void onLoginV2({ email: "login@example.com", password: "secret" }).catch(() => undefined)}>
        test-login
      </button>
      <button onClick={() => void onRegisterStart({
        email: "register@example.com",
        name: "Register",
        password: "secret",
      }).catch(() => undefined)}>
        test-register
      </button>
      <button onClick={() => void onPasswordResetStart({
        email: "reset@example.com",
      }).catch(() => undefined)}>
        test-reset
      </button>
    </div>
  ),
}));

vi.mock("../features/shell/WorkbenchShell", () => ({
  WorkbenchShell: ({
    conversation,
    draftThread,
    onRecover,
    recovery,
    researchRepository,
    selectedChannel,
    selectedChannelConversation,
    shell,
    workspace,
  }: {
    conversation: { state: { activeThreadId: string | null } };
    draftThread: boolean;
    onRecover?: () => Promise<void>;
    recovery?: { phase: string };
    researchRepository?: { brokerReports: { actions: { load: () => unknown } } };
    selectedChannel: unknown;
    selectedChannelConversation: unknown;
    shell: { actions: { logout: () => void } };
    workspace: {
      actions: { archiveThread: (threadId: string) => Promise<unknown> | unknown };
    };
  }) => {
    const state = conversation.state;
    selectedChannelBinding(selectedChannel);
    selectedChannelConversationBinding(selectedChannelConversation);
    workbenchShellBinding({ draftThread, state });
    return (
      <div>
        <input aria-label="test-local-draft" />
        <button onClick={() => void onRecover?.()}>test-recover</button>
        <span>{recovery?.phase}</span>
        <button onClick={shell.actions.logout}>test-logout</button>
        {state.activeThreadId ? (
          <button onClick={() => void workspace.actions.archiveThread(state.activeThreadId!)}>
            test-archive-active
          </button>
        ) : null}
        {researchRepository ? (
          <button onClick={() => researchRepository.brokerReports.actions.load()}>
            test-report-load
          </button>
        ) : null}
      </div>
    );
  },
}));

vi.mock("../platform/desktop-bootstrap", () => ({
  LOCAL_BACKEND_STARTUP_STAGES: [
    "localBackendProcessStarting",
    "preparingData",
    "agentRuntimeStarting",
    "agentRuntimeHandshake",
    "securitySetup",
    "accountSession",
    "settings",
    "meetingRecovery",
    "productModules",
    "transferRecovery",
    "automations",
    "ready",
  ],
  INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS: {
    stage: "localBackendProcessStarting",
    sequence: 0,
    elapsedMs: 0,
  },
  localBackendStartupStages: (platform = window.catalystDesktop?.platform) => {
    const stages = [
      "localBackendProcessStarting",
      "preparingData",
      "agentRuntimeStarting",
      "agentRuntimeHandshake",
      "securitySetup",
      "accountSession",
      "settings",
      "meetingRecovery",
      "productModules",
      "transferRecovery",
      "automations",
      "ready",
    ];
    return platform === "win32" ? stages : stages.filter((stage) => stage !== "securitySetup");
  },
  replaceLocalBackend: vi.fn(() => new Promise(() => undefined)),
  recoverLocalBackend: vi.fn(() => new Promise(() => undefined)),
  shutdownLocalBackend: vi.fn(async () => undefined),
  startLocalBackend: vi.fn(() => new Promise(() => undefined)),
  subscribeLocalBackendStartupProgress: vi.fn(() => () => undefined),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  selectedChannelBinding.mockClear();
  workbenchShellBinding.mockClear();
  selectedChannelConversationBinding.mockClear();
  recordFailure.mockClear();
});

const oldBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-old",
  transport: "stdio",
};
const newBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-new",
  transport: "stdio",
};
const intermediateBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-intermediate",
  transport: "stdio",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function fakeSession(
  rootState: "signedOut" | "inviteRequired" | "ready",
  commands: Partial<WorkbenchSession["commands"]>,
  disconnect: () => void = vi.fn(),
): WorkbenchSession {
  const store = createWorkbenchStore();
  store.setState({
    rootState,
    account: rootState === "ready"
      ? {
          authenticated: true,
          access: "active",
          accountId: "user-1",
          accountEpoch: 1,
          authoritySource: "live",
          capabilities: [],
          user: { id: "user-1", email: "user@example.com", name: "User", role: "member" },
        }
      : {
          authenticated: rootState === "inviteRequired",
          access: rootState,
          capabilities: [],
        },
  });
  const featureCommands = {
    readPptProCapability: vi.fn(async () => ({
      available: false as const,
      reason: "modelUnavailable" as const,
    })),
    researchRepository: { brokerReports: {} },
    selectedChannel: { followedCompanies: {}, home: {}, rss: {}, wechat: {} },
  };
  return {
    commands: { ...featureCommands, ...commands } as WorkbenchSession["commands"],
    disconnect,
    store,
  };
}

const accountResult = {
  authenticated: true,
  access: "active" as const,
  accountId: "user-1",
  accountEpoch: 1,
  authoritySource: "live" as const,
  capabilities: [],
  user: { id: "user-1", email: "user@example.com", name: "User", role: "member" },
};

function readyModelState() {
  return {
    catalogStatus: "ready" as const,
    selectedModelId: "deepseek/deepseek-v4-pro",
    providerCatalog: {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [{
          id: "deepseek/deepseek-v4-pro",
          displayName: "DeepSeek V4 Pro",
          reserved: false,
        }],
      }],
      searchServices: [],
    },
  };
}

describe("App", () => {
  it.each([true, false])("preserves mounted UI only for the same account after manual recovery: %s", async (sameAccount) => {
    const previous = fakeSession("ready", {});
    previous.store.setState({ rootState: "degraded" });
    const next = fakeSession("ready", {});
    if (!sameAccount) next.store.setState({ account: { ...accountResult, accountId: "user-2" } });
    const pending = deferred<DesktopLocalBackendBootstrap>();
    const recover = vi.fn(() => pending.promise);
    const connect = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(next);
    render(<App connect={connect} recoverLocalBackend={recover} startLocalBackend={async () => oldBootstrap} />);
    const input = await screen.findByLabelText("test-local-draft");
    fireEvent.change(input, { target: { value: "unsent draft" } });
    fireEvent.click(screen.getByRole("button", { name: "test-recover" }));
    await screen.findByText("recovering");
    expect(screen.getByLabelText("test-local-draft")).toBe(input);
    await act(async () => pending.resolve(newBootstrap));
    await screen.findByText("recovered");
    const currentInput = screen.getByLabelText("test-local-draft");
    expect(currentInput === input).toBe(sameAccount);
    expect(currentInput).toHaveValue(sameAccount ? "unsent draft" : "");
    expect(previous.disconnect).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledOnce();
  });

  it("uses a sanitized failure message in the render fallback", () => {
    const state = AppErrorBoundary.getDerivedStateFromError(
      new Error("password=should-not-reach-the-fallback"),
    );

    expect(state.error?.message).toBe("界面渲染失败。");
  });

  it("offers recovery without claiming background work stopped or data is unaffected", () => {
    const boundary = new AppErrorBoundary({ children: null });
    boundary.state = AppErrorBoundary.getDerivedStateFromError(new Error("render failed"));
    render(boundary.render());

    expect(screen.getByRole("alert")).toHaveTextContent("当前界面无法正常显示。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("工作区已停止");
    expect(screen.getByRole("alert")).not.toHaveTextContent("即可恢复");
    expect(screen.getByRole("alert")).not.toHaveTextContent("不受影响");
    expect(screen.getByRole("button", { name: "重新加载工作区" })).toBeVisible();
  });

  it("records render failures while preserving the development console error", () => {
    const error = new Error("render failed");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boundary = new AppErrorBoundary({ children: null });

    try {
      boundary.componentDidCatch(error, { componentStack: "\n    at BrokenView" });

      expect(recordFailure).toHaveBeenCalledWith("react.render", error);
      expect(consoleError).toHaveBeenCalledWith(
        "[workbench] uncaught render error",
        error,
        "\n    at BrokenView",
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("binds the selected-channel Home to conversation capabilities without project actions", async () => {
    const interruptTurn = vi.fn(async () => undefined);
    const listArtifacts = vi.fn(async () => ({ data: [] }));
    const prewarmCapabilities = vi.fn(async () => undefined);
    const respondToInteraction = vi.fn(async () => undefined);
    const selectModel = vi.fn();
    const updateThreadModel = vi.fn(async () => undefined);
    const session = fakeSession("ready", {
      interruptTurn,
      listArtifacts,
      prewarmCapabilities,
      respondToInteraction,
      selectModel,
      updateThreadModel,
    } as unknown as Partial<WorkbenchSession["commands"]>);
    const catalog = readyModelState();
    session.store.setState({
      ...catalog,
      capabilities: [{ id: "deep-research", kind: "skill", version: "1.0.0" }],
      // Two reachable models, one of them published. Selected Channel used to receive the account's
      // whole catalog while an ordinary conversation received the product's offer, so its picker
      // listed models no other surface would show; the assertion below is what pins the two
      // surfaces to the same offer.
      providerCatalog: {
        ...catalog.providerCatalog,
        modelProviders: [
          ...catalog.providerCatalog.modelProviders,
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified" as const,
            models: [{
              id: "qwen/qwen3.8-flash",
              displayName: "Qwen3.8 Flash",
              reserved: false,
            }],
          },
        ],
      },
      threads: {},
    });

    render(<App connect={async () => session} startLocalBackend={async () => oldBootstrap} />);
    await waitFor(() => expect(selectedChannelConversationBinding).toHaveBeenCalled());
    const conversation = selectedChannelConversationBinding.mock.lastCall?.[0] as {
      models: Array<{ modelId: string }>;
      onInterrupt(threadId: string, turnId: string): void;
      onListArtifacts(): Promise<unknown>;
      onPrewarm(skills: unknown[]): Promise<void>;
      onRespond(interaction: unknown, response: unknown): Promise<void>;
      onSelectModel(
        threadId: string | null,
        modelId: string,
        reasoningEffort: "high" | "xhigh",
      ): Promise<unknown> | void;
      onLoadProjectFiles?: unknown;
      onSearchProjectFiles?: unknown;
    };

    conversation.onInterrupt("home-thread", "turn-1");
    await conversation.onListArtifacts();
    await conversation.onPrewarm([]);
    await conversation.onRespond({ id: "interaction-1" }, { decision: "accept" });
    await conversation.onSelectModel("home-thread", "deepseek/deepseek-v4-pro", "xhigh");
    conversation.onSelectModel(null, "deepseek/deepseek-v4-pro", "high");

    expect(conversation.models).toEqual([
      expect.objectContaining({ modelId: "deepseek/deepseek-v4-pro" }),
      expect.objectContaining({ modelId: "qwen/qwen3.8-flash" }),
    ]);
    expect(interruptTurn).toHaveBeenCalledWith("home-thread", "turn-1");
    expect(listArtifacts).toHaveBeenCalledOnce();
    expect(prewarmCapabilities).toHaveBeenCalledWith([]);
    expect(respondToInteraction).toHaveBeenCalled();
    expect(updateThreadModel).toHaveBeenCalledWith(
      "home-thread",
      "deepseek/deepseek-v4-pro",
      "xhigh",
    );
    expect(selectModel).toHaveBeenCalledWith("deepseek/deepseek-v4-pro");
    expect(conversation.onLoadProjectFiles).toBeUndefined();
    expect(conversation.onSearchProjectFiles).toBeUndefined();
  });

  it("binds every followed-companies page action to the existing controller", async () => {
    const followedCompanies = {
      load: vi.fn(async () => undefined),
      prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
      finishLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
      checkLogin: vi.fn(async () => ({ status: "loggedIn" as const })),
      search: vi.fn(async () => ({ searchSessionId: "search-1", groups: [] })),
      follow: vi.fn(async () => undefined),
      unfollow: vi.fn(async () => undefined),
      startUpdate: vi.fn(async () => undefined),
      stopUpdate: vi.fn(async () => undefined),
      loadCompanies: vi.fn(async () => undefined),
      loadEvents: vi.fn(async () => undefined),
      loadCompany: vi.fn(async () => undefined),
      loadModuleRows: vi.fn(async () => undefined),
    };
    const session = fakeSession("ready", {
      selectedChannel: { followedCompanies, wechat: {} } as unknown as
        WorkbenchSession["commands"]["selectedChannel"],
    });
    render(<App connect={async () => session} startLocalBackend={async () => oldBootstrap} />);
    await waitFor(() => expect(selectedChannelBinding).toHaveBeenCalled());
    const binding = selectedChannelBinding.mock.lastCall?.[0] as {
      followedCompanies: {
        actions: Record<string, (...args: never[]) => Promise<unknown>>;
      };
    };
    const actions = binding.followedCompanies.actions;
    const request = { searchSessionId: "search-1", selections: [] };
    await actions.load();
    await actions.prepareLogin();
    await actions.finishLogin();
    await actions.checkLogin();
    await actions.search(["腾讯"] as never);
    await actions.confirm(request as never);
    await actions.unfollow("91440300708461136T" as never);
    await actions.startUpdate();
    await actions.stopUpdate();
    await actions.loadMoreCompanies();
    await actions.loadMoreEvents();
    await actions.loadCompany("91440300708461136T" as never);
    await actions.loadModuleRows(
      "91440300708461136T" as never,
      "shareholders" as never,
      true as never,
    );

    expect(followedCompanies.load).toHaveBeenCalledOnce();
    expect(followedCompanies.prepareLogin).toHaveBeenCalledOnce();
    expect(followedCompanies.finishLogin).toHaveBeenCalledOnce();
    expect(followedCompanies.checkLogin).toHaveBeenCalledOnce();
    expect(followedCompanies.search).toHaveBeenCalledWith(["腾讯"]);
    expect(followedCompanies.follow).toHaveBeenCalledWith(request);
    expect(followedCompanies.unfollow).toHaveBeenCalledWith("91440300708461136T");
    expect(followedCompanies.startUpdate).toHaveBeenCalledOnce();
    expect(followedCompanies.stopUpdate).toHaveBeenCalledOnce();
    expect(followedCompanies.loadCompanies).toHaveBeenCalledWith({ followed: true }, true);
    expect(followedCompanies.loadEvents).toHaveBeenCalledWith({}, true);
    expect(followedCompanies.loadCompany).toHaveBeenCalledWith("91440300708461136T");
    expect(followedCompanies.loadModuleRows).toHaveBeenCalledWith(
      "91440300708461136T",
      "shareholders",
      true,
    );
  });

  it("binds the broker report controller into the Workbench shell", async () => {
    const load = vi.fn();
    const session = fakeSession("ready", {
      researchRepository: {
        brokerReports: {
          clearSearch: vi.fn(),
          closeReader: vi.fn(),
          contentSource: vi.fn(),
          download: vi.fn(),
          load,
          loadMore: vi.fn(),
          openReport: vi.fn(),
          refresh: vi.fn(),
          search: vi.fn(),
          setScrollTop: vi.fn(),
        },
        invalidate: vi.fn(),
      },
    } as unknown as Partial<WorkbenchSession["commands"]>);

    render(<App connect={async () => session} startLocalBackend={async () => oldBootstrap} />);
    fireEvent.click(await screen.findByRole("button", { name: "test-report-load" }));

    expect(load).toHaveBeenCalledOnce();
  });

  it("polls an active meeting so live transcript and finalization progress stay current", async () => {
    vi.useFakeTimers();
    try {
      const readMeetingTranscription = vi.fn(async () => session.store.getState().meetingTranscription);
      const session = fakeSession("ready", { readMeetingTranscription });
      session.store.setState({
        meetingTranscription: {
          sessionId: "meeting-live",
          source: "offlineLive",
          state: "recording",
          elapsedMs: 0,
          inputName: null,
          progress: null,
          segments: [],
          transcriptPath: null,
          recordingAvailable: false,
          errorCode: null,
        },
      });

      render(<App connect={async () => session} startLocalBackend={async () => oldBootstrap} />);
      await act(async () => Promise.resolve());
      await act(async () => vi.advanceTimersByTimeAsync(1_100));

      expect(readMeetingTranscription).toHaveBeenCalledTimes(2);
      session.store.setState({
        meetingTranscription: {
          ...session.store.getState().meetingTranscription,
          state: "completed",
        },
      });
      await act(async () => Promise.resolve());
      await act(async () => vi.advanceTimersByTimeAsync(1_000));

      expect(readMeetingTranscription).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the Cata workbench root landmark", () => {
    vi.stubGlobal("catalystDesktop", { getVersion: async () => "1.2.3" });
    const { container } = render(<App startLocalBackend={() => new Promise(() => undefined)} />);

    expect(
      screen.getByRole("application", { name: "Cata" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("application", { name: "Cata" })).toHaveClass("startup-shell");
    expect(container.querySelector('.rail-brand[aria-label="Cata"]')).toBeInTheDocument();
    expect(container.querySelector("[data-catalyst-mark]")).toBeInTheDocument();
    expect(screen.getByText("正在初始化：启动本地服务")).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "Cata 本地服务初始化进度" })).toHaveValue(1);
    return waitFor(() => expect(screen.getByText("v1.2.3")).toBeVisible());
  });

  it("shows the current local service stage without exposing the raw startup failure", async () => {
    let publish!: (progress: {
      stage: "agentRuntimeHandshake";
      sequence: number;
      elapsedMs: number;
    }) => void;
    const start = deferred<DesktopLocalBackendBootstrap>();
    render(<App
      startLocalBackend={() => start.promise}
      subscribeStartupProgress={(callback) => {
        publish = callback;
        return () => undefined;
      }}
    />);

    vi.useFakeTimers();
    try {
      act(() => publish({ stage: "agentRuntimeHandshake", sequence: 3, elapsedMs: 6428 }));
      expect(screen.getByText("正在初始化：连接本地智能服务")).toBeVisible();
      expect(screen.getByText("正在等待本地智能服务完成初始化。")).toBeVisible();
      expect(screen.getByText("第 4/11 步 · 6.4 秒")).toBeVisible();

      act(() => vi.advanceTimersByTime(30_000));
      expect(screen.getByText("第 4/11 步 · 36.4 秒")).toBeVisible();
      expect(screen.getByText(/仍在处理中/u)).toBeVisible();

      await act(async () => start.reject(new Error("initialize failed: pipe closed")));
      expect(screen.getByText("初始化失败阶段：连接本地智能服务")).toBeVisible();
      expect(screen.getByText("智能服务未能启动。请重试；如持续发生，请重启 Cata。")).toBeVisible();
      expect(screen.queryByText("initialize failed: pipe closed")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重试启动" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits the ready state before replacing startup with the connected session", async () => {
    vi.useFakeTimers();
    try {
      let publish!: (progress: {
        stage: "ready";
        sequence: number;
        elapsedMs: number;
      }) => void;
      const start = deferred<DesktopLocalBackendBootstrap>();
      const session = fakeSession("ready", {});
      render(<App
        connect={async () => session}
        startLocalBackend={() => start.promise}
        subscribeStartupProgress={(callback) => {
          publish = callback;
          return () => undefined;
        }}
      />);

      act(() => publish({ stage: "ready", sequence: 11, elapsedMs: 6800 }));
      await act(async () => start.resolve(oldBootstrap));

      expect(screen.getByText("正在初始化：建立桌面连接")).toBeVisible();
      expect(screen.getByText("第 11/11 步 · 6.8 秒")).toBeVisible();
      expect(screen.queryByRole("button", { name: "test-logout" })).not.toBeInTheDocument();

      await act(async () => vi.advanceTimersByTimeAsync(249));
      expect(screen.getByText("正在初始化：建立桌面连接")).toBeVisible();
      expect(screen.queryByRole("button", { name: "test-logout" })).not.toBeInTheDocument();

      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByRole("button", { name: "test-logout" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves Local Backend ownership with the Tauri host across React remounts", () => {
    vi.mocked(shutdownLocalBackend).mockClear();
    const view = render(<App startLocalBackend={() => new Promise(() => undefined)} />);

    view.unmount();

    expect(shutdownLocalBackend).not.toHaveBeenCalled();
  });

  it("starts an empty workspace in draft mode so the composer is enabled", () => {
    expect(initialDraftThread(null)).toBe(true);
    expect(initialDraftThread("thread-1")).toBe(false);
  });

  it("returns the main pane to a new-task draft after the active thread is archived", async () => {
    let session!: WorkbenchSession;
    const setDraftPlacement = vi.fn();
    const archiveThread = vi.fn(async (threadId: string) => {
      expect(threadId).toBe("thread-current");
      session.store.setState({ activeThreadId: null });
    });
    session = fakeSession("ready", {
      archiveThread,
      setDraftPlacement,
    });
    session.store.setState({ activeThreadId: "thread-current" });

    render(<App connect={async () => session} startLocalBackend={async () => oldBootstrap} />);
    fireEvent.click(await screen.findByRole("button", { name: "test-archive-active" }));

    await waitFor(() => expect(workbenchShellBinding).toHaveBeenLastCalledWith({
      draftThread: true,
      state: expect.objectContaining({ activeThreadId: null }),
    }));
    expect(setDraftPlacement).toHaveBeenCalledWith({ type: "temporary" });
  });

  it.each([
    ["test-login", "signedOut", "loginV2"],
    ["test-logout", "ready", "logout"],
  ] as const)(
    "disconnects the old event stream before replacing and hydrating after %s",
    async (button, rootState, method) => {
      const order: string[] = [];
      const operation = vi.fn(async () => {
        order.push(`operation:${method}`);
        return accountResult;
      });
      const oldSession = fakeSession(rootState, { [method]: operation }, () => {
        order.push("disconnect:old");
      });
      const newSession = fakeSession("ready", {}, vi.fn());
      const replacementBootstrap = deferred<DesktopLocalBackendBootstrap>();
      const connect = vi.fn(async (bootstrap: DesktopLocalBackendBootstrap) => {
        order.push(`connect:${bootstrap.serviceInstanceId}:${bootstrap.transport}`);
        return connect.mock.calls.length === 1 ? oldSession : newSession;
      });
      const replaceLocalBackend = vi.fn(async () => {
        order.push("replace");
        return replacementBootstrap.promise;
      });

      render(<App
        connect={connect}
        replaceLocalBackend={replaceLocalBackend}
        startLocalBackend={async () => oldBootstrap}
      />);
      await screen.findByRole("button", { name: button });
      fireEvent.click(screen.getByRole("button", { name: button }));

      expect(await screen.findByText("正在安全进入你的工作区：启动本地服务")).toBeVisible();
      expect(screen.getByText("账号状态已更新，正在重新连接本地服务。")).toBeVisible();
      expect(screen.getByText("第 1/11 步 · 0.0 秒")).toBeVisible();
      expect(screen.queryByText(/正在初始化：/)).not.toBeInTheDocument();
      expect(screen.getByRole("progressbar", {
        name: /账号工作区安全过渡底层进度：启动本地服务，第 1\/11 步/,
      })).toHaveValue(1);

      await act(async () => replacementBootstrap.resolve(newBootstrap));
      await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
      expect(order).toEqual([
        "connect:service-old:stdio",
        `operation:${method}`,
        "disconnect:old",
        "replace",
        "connect:service-new:stdio",
      ]);
      expect(connect.mock.calls[1][0]).not.toEqual(connect.mock.calls[0][0]);
    },
  );

  it("does not disconnect or restart when an account mutation rejects", async () => {
    const mutationError = new Error("account cleanup failed");
    const disconnect = vi.fn();
    const session = fakeSession("signedOut", {
      loginV2: vi.fn(async () => { throw mutationError; }),
    }, disconnect);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const connect = vi.fn(async () => session);

    render(<App connect={connect} replaceLocalBackend={replaceLocalBackend} startLocalBackend={async () => oldBootstrap} />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

    await waitFor(() => expect(session.commands.loginV2).toHaveBeenCalledOnce());
    expect(disconnect).not.toHaveBeenCalled();
    expect(replaceLocalBackend).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("does not replace the Local Backend for registration or password recovery steps", async () => {
    const disconnect = vi.fn();
    const registerStart = vi.fn(async () => undefined);
    const passwordResetStart = vi.fn(async () => undefined);
    const session = fakeSession("signedOut", {
      passwordResetStart,
      registerStart,
    }, disconnect);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const connect = vi.fn(async () => session);

    render(<App
      connect={connect}
      replaceLocalBackend={replaceLocalBackend}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-register" }));
    fireEvent.click(screen.getByRole("button", { name: "test-reset" }));

    await waitFor(() => {
      expect(registerStart).toHaveBeenCalledOnce();
      expect(passwordResetStart).toHaveBeenCalledOnce();
    });
    expect(disconnect).not.toHaveBeenCalled();
    expect(replaceLocalBackend).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("preserves a claimed-history notice across automatic Backend replacement", async () => {
    const oldSession = fakeSession("signedOut", {
      loginV2: vi.fn(async () => ({
        ...accountResult,
        legacyHistoryRecovered: true as const,
      })),
    });
    const replacementSession = fakeSession("ready", {});
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? oldSession : replacementSession
    ));

    render(<App
      connect={connect}
      replaceLocalBackend={async () => newBootstrap}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    expect(replacementSession.store.getState().legacyHistoryNotice).toBe(true);
  });

  it.each(["replacement", "hydration"] as const)(
    "keeps the old session disconnected and shows a safe error if %s fails",
    async (failurePoint) => {
      const disconnect = vi.fn();
      const session = fakeSession("signedOut", { loginV2: vi.fn(async () => accountResult) }, disconnect);
      const replaceLocalBackend = vi.fn(async () => {
        if (failurePoint === "replacement") throw new Error("replace failed");
        return newBootstrap;
      });
      const connect = vi.fn(async () => {
        if (connect.mock.calls.length > 1) throw new Error("hydrate failed");
        return session;
      });

      render(<App connect={connect} replaceLocalBackend={replaceLocalBackend} startLocalBackend={async () => oldBootstrap} />);
      fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

      expect(await screen.findByText("无法安全进入你的工作区")).toBeVisible();
      expect(screen.getByText("账号工作区切换失败阶段：启动本地服务")).toBeVisible();
      expect(screen.getByRole("button", { name: "重试进入工作区" })).toBeVisible();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: "test-login" })).not.toBeInTheDocument();
    },
  );

  it("deduplicates concurrent account boundary requests", async () => {
    const pending = deferred<typeof accountResult>();
    const loginV2 = vi.fn(() => pending.promise);
    const oldSession = fakeSession("signedOut", { loginV2 }, vi.fn());
    const newSession = fakeSession("ready", {}, vi.fn());
    const connect = vi.fn(async () => connect.mock.calls.length === 1 ? oldSession : newSession);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);

    render(<App connect={connect} replaceLocalBackend={replaceLocalBackend} startLocalBackend={async () => oldBootstrap} />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));
    fireEvent.click(screen.getByRole("button", { name: "test-login" }));

    expect(loginV2).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(accountResult));
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    expect(replaceLocalBackend).toHaveBeenCalledOnce();
  });

  it("replaces Local Backend after a successful account mutation even when App unmounts first", async () => {
    const pending = deferred<typeof accountResult>();
    const disconnect = vi.fn();
    const oldSession = fakeSession("signedOut", { loginV2: vi.fn(() => pending.promise) }, disconnect);
    const connect = vi.fn(async () => oldSession);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const view = render(<App
      connect={connect}
      replaceLocalBackend={replaceLocalBackend}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

    view.unmount();
    await act(async () => pending.resolve(accountResult));
    await waitFor(() => expect(replaceLocalBackend).toHaveBeenCalledOnce());

    expect(disconnect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("disconnects every session published before a pending account boundary replaces Local Backend", async () => {
    const order: string[] = [];
    const pending = deferred<typeof accountResult & { legacyHistoryRecovered: true }>();
    const firstSession = fakeSession(
      "signedOut",
      { loginV2: vi.fn(() => pending.promise) },
      vi.fn(() => order.push("disconnect:first")),
    );
    const secondSession = fakeSession(
      "signedOut",
      {},
      vi.fn(() => order.push("disconnect:second")),
    );
    const replacementSession = fakeSession("ready", {}, vi.fn());
    const connect = vi.fn(async (bootstrap: DesktopLocalBackendBootstrap) => {
      order.push(`connect:${bootstrap.serviceInstanceId}`);
      if (bootstrap === oldBootstrap) return firstSession;
      if (bootstrap === intermediateBootstrap) return secondSession;
      return replacementSession;
    });
    const replaceLocalBackend = vi.fn(async () => {
      order.push("replace");
      return newBootstrap;
    });
    const view = render(<App
      connect={connect}
      replaceLocalBackend={replaceLocalBackend}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

    view.rerender(<App
      connect={connect}
      replaceLocalBackend={replaceLocalBackend}
      startLocalBackend={async () => intermediateBootstrap}
    />);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    await act(async () => pending.resolve({
      ...accountResult,
      legacyHistoryRecovered: true,
    }));
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(3));

    expect(firstSession.disconnect).toHaveBeenCalledOnce();
    expect(secondSession.disconnect).toHaveBeenCalledOnce();
    expect(order.indexOf("disconnect:first")).toBeLessThan(order.indexOf("replace"));
    expect(order.indexOf("disconnect:second")).toBeLessThan(order.indexOf("replace"));
    expect(replacementSession.store.getState().legacyHistoryNotice).toBe(false);
    expect(screen.getByRole("button", { name: "test-logout" })).toBeInTheDocument();
  });

  it("disconnects an in-flight session generation when an account boundary supersedes it", async () => {
    const pendingAccount = deferred<typeof accountResult>();
    const pendingSession = deferred<WorkbenchSession>();
    const firstSession = fakeSession(
      "signedOut",
      { loginV2: vi.fn(() => pendingAccount.promise) },
      vi.fn(),
    );
    const inFlightSession = fakeSession("signedOut", {}, vi.fn());
    const replacementSession = fakeSession("ready", {}, vi.fn());
    const connect = vi.fn((bootstrap: DesktopLocalBackendBootstrap) => {
      if (bootstrap === oldBootstrap) return Promise.resolve(firstSession);
      if (bootstrap === intermediateBootstrap) return pendingSession.promise;
      return Promise.resolve(replacementSession);
    });
    const view = render(<App
      connect={connect}
      replaceLocalBackend={async () => newBootstrap}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));

    view.rerender(<App
      connect={connect}
      replaceLocalBackend={async () => newBootstrap}
      startLocalBackend={async () => intermediateBootstrap}
    />);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    await act(async () => pendingAccount.resolve(accountResult));
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(3));
    await act(async () => pendingSession.resolve(inFlightSession));

    await waitFor(() => expect(inFlightSession.disconnect).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "test-logout" })).toBeInTheDocument();
  });

  it("disconnects a replacement session that finishes after unmount", async () => {
    const pendingSession = deferred<WorkbenchSession>();
    const oldSession = fakeSession("signedOut", { loginV2: vi.fn(async () => accountResult) }, vi.fn());
    const replacementDisconnect = vi.fn();
    const replacementSession = fakeSession("ready", {}, replacementDisconnect);
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? oldSession : pendingSession.promise
    ));
    const view = render(<App
      connect={connect}
      replaceLocalBackend={async () => newBootstrap}
      startLocalBackend={async () => oldBootstrap}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "test-login" }));
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

    view.unmount();
    await act(async () => pendingSession.resolve(replacementSession));

    expect(replacementDisconnect).toHaveBeenCalledOnce();
  });
});

describe("sendConnectedTurn", () => {

  it("never injects frozen project context into new or existing Turns", async () => {
    const store = createWorkbenchStore();
    const startTurn = vi.fn(async () => undefined);
    const commands = {
      movePlacement: vi.fn(), setDraftPlacement: vi.fn(), startTurn,
      steerTurn: vi.fn(),
    };
    await sendConnectedTurn({
      attachments: [{
        name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file",
      }], commands, draftThread: true, leaveDraftMode: vi.fn(),
      prompt: "draft", reasoningEffort: "xhigh", skills: [], store,
      startNativeThread: vi.fn(async () => ({ id: "thread-new", cwd: "", ephemeral: false,
        modelProvider: "catalyst", name: null, preview: "", turns: [] })),
    });
    expect(startTurn).toHaveBeenLastCalledWith("thread-new", expect.objectContaining({
      attachments: [{ name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" }],
      reasoningEffort: "xhigh",
    }));

    store.setState({
      activeThreadId: "thread-1",
    });
    await sendConnectedTurn({
      commands, draftThread: false, leaveDraftMode: vi.fn(),
      permissionMode: "fullAccess", prompt: "existing", skills: [], store, startNativeThread: vi.fn(),
    });
    expect(startTurn).toHaveBeenLastCalledWith("thread-1", expect.objectContaining({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "dangerFullAccess",
    }));
  });

  it("uses a launcher Skill through the created thread defaults like standard chat", async () => {
    const store = createWorkbenchStore();
    const startTurn = vi.fn(async () => undefined);
    const startNativeThread = vi.fn(async () => ({ id: "thread-launch" }));
    await sendConnectedTurn({
      commands: {
        movePlacement: vi.fn(), setDraftPlacement: vi.fn(),
        startTurn, steerTurn: vi.fn(),
      },
      draftThread: true,
      leaveDraftMode: vi.fn(),
      prompt: "launch",
      skills: [{ id: "industry-report", version: "1" }],
      startNativeThread,
      store,
    });

    expect(startNativeThread).toHaveBeenCalledWith(
      [{ id: "industry-report", version: "1" }],
      { type: "temporary" },
      "high",
      "fullAccess",
      undefined,
    );
    expect(startTurn).toHaveBeenCalledWith("thread-launch", expect.objectContaining({
      explicitSkills: [],
    }));
  });

  it("never inherits the previous thread cwd when creating a temporary thread", async () => {
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-old",
      draftPlacement: { type: "temporary" },
      threads: {
        "thread-old": {
          id: "thread-old", cwd: "/wrong/previous/cwd", ephemeral: false,
          modelProvider: "catalyst", name: null, preview: "old", turns: [],
        },
      },
    });
    const startNativeThread = vi.fn(async () => ({ id: "thread-new" }));
    const movePlacement = vi.fn();

    await sendConnectedTurn({
      commands: {
        movePlacement, setDraftPlacement: vi.fn(),
        startTurn: vi.fn(), steerTurn: vi.fn(),
      },
      draftThread: true,
      leaveDraftMode: vi.fn(),
      prompt: "new",
      skills: [],
      startNativeThread,
      store,
    });

    expect(startNativeThread).toHaveBeenCalledWith(
      [],
      { type: "temporary" },
      "high",
      "fullAccess",
      undefined,
    );
    expect(movePlacement).not.toHaveBeenCalled();
  });

  it("creates a project thread with its initial placement instead of moving it afterwards", async () => {
    const store = createWorkbenchStore();
    store.setState({
      draftPlacement: { type: "projectRoot", projectId: "project-1" },
    });
    const startNativeThread = vi.fn(async () => ({ id: "thread-project" }));
    const movePlacement = vi.fn();

    await sendConnectedTurn({
      commands: {
        movePlacement, setDraftPlacement: vi.fn(),
        startTurn: vi.fn(), steerTurn: vi.fn(),
      },
      draftThread: true,
      leaveDraftMode: vi.fn(),
      prompt: "project",
      skills: [],
      startNativeThread,
      store,
    });

    expect(startNativeThread).toHaveBeenCalledWith(
      [],
      { type: "projectRoot", projectId: "project-1" },
      "high",
      "fullAccess",
      undefined,
    );
    expect(movePlacement).not.toHaveBeenCalled();
  });

  it("tracks running-turn input as a pending steer with an exact fresh-turn fallback", async () => {
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-1",
      threads: {
        "thread-1": {
          id: "thread-1", cwd: "/workspace", ephemeral: false, modelProvider: "catalyst",
          name: null, preview: "working",
          turns: [{ id: "turn-active", items: [], state: "inProgress" }],
        },
      },
    });
    const startTurn = vi.fn(async () => undefined);
    const steerTurn = vi.fn(async () => undefined);

    await sendConnectedTurn({
      commands: {
        movePlacement: vi.fn(), setDraftPlacement: vi.fn(),
        startTurn, steerTurn,
      },
      draftThread: false, leaveDraftMode: vi.fn(), prompt: "算了，先不做了", skills: [], store,
      startNativeThread: vi.fn(),
    });

    expect(steerTurn).toHaveBeenCalledWith(
      "thread-1",
      "turn-active",
      { prompt: "算了，先不做了" },
      {
        prompt: "算了，先不做了",
        reasoningEffort: "high",
        approvalPolicy: "never",
        approvalsReviewer: "user",
        attachments: [],
        sandbox: "dangerFullAccess",
        explicitSkills: [],
        externalCapabilities: [],
      },
    );
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("starts the preserved input when the active Turn finishes before steer arrives", async () => {
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-1",
      threads: {
        "thread-1": {
          id: "thread-1", cwd: "/workspace", ephemeral: false, modelProvider: "catalyst",
          name: null, preview: "working",
          turns: [{ id: "turn-active", items: [], state: "inProgress" }],
        },
      },
    });
    const startTurn = vi.fn(async () => undefined);
    const steerTurn = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "turn_no_active",
        message: "The active Turn already completed.",
      });
    });

    await sendConnectedTurn({
      commands: {
        movePlacement: vi.fn(), setDraftPlacement: vi.fn(),
        startTurn, steerTurn,
      },
      draftThread: false, leaveDraftMode: vi.fn(), prompt: "new instruction", skills: [], store,
      startNativeThread: vi.fn(),
    });

    expect(startTurn).toHaveBeenCalledWith("thread-1", expect.objectContaining({
      prompt: "new instruction",
    }));
  });

  it("propagates send failures so Composer can restore prompt and attachments", async () => {
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: "thread-1" });
    const base = {
      draftThread: false, leaveDraftMode: vi.fn(), prompt: "retry",
      skills: [], store, startNativeThread: vi.fn(),
    };
    const sendFailure = new Error("send failed");
    await expect(sendConnectedTurn({ ...base, commands: {
      movePlacement: vi.fn(), setDraftPlacement: vi.fn(),
      startTurn: vi.fn(async () => { throw sendFailure; }), steerTurn: vi.fn(),
    } })).rejects.toBe(sendFailure);
  });
});
