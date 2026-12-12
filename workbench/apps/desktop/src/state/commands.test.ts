// Core regression: facade workflows, event/mutation coordination and scoped failure ownership.
// Fixture owner/isolation: this file owns fresh stores, mock clients and deferred responses.
// Trigger: changes to Workbench command composition or cross-owner state invariants.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/state/commands.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.
// 下方职责段均为核心回归，继承本文件的独立 store/client fixture；段内名称表达具体行为。
// 最小入口沿用上面的精确文件；单一行为可加 -t "<现有完整用例名>"。
// 职责段注释不是 Vitest describe 名称；共享 facade/epoch 规则变化才运行整个文件。
// 生产 transport、服务端授权/持久化与原生 appearance 均不在这些 mock 协同证明内。

// Boundary: Renderer state-orchestration tests; verifies Workbench Local Backend delegation and safe projections.

import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  AutomationDefinition,
  PlacementTarget,
  ProductSnapshot,
  RuntimeDiagnosticResource,
  TaskResource,
  ThreadResource,
} from "../local-backend/contracts";
import { type LocalApiClient, LocalApiError } from "../local-backend/local-api-client";
import type { PptProStartRequest } from "../local-backend/ppt-pro/contracts";
import type { SelectedChannelClients } from "../local-backend/selected-channel";
import type { ResearchRepositoryClients } from "../local-backend/research-repository";
import { WorkbenchCommands } from "./commands";
import { ThreadLifecycleCommands } from "./commands/ThreadLifecycleCommands";
import { createWorkbenchStore } from "./workbench-store";
import { appearanceHostBridge } from "../platform/appearance-host";

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
};

const snapshot: ProductSnapshot = {
  revision: 1,
  state: "ready",
  account: active,
  runtime: { connected: true, privateProtocolVersion: 36 },
};

const thread: ThreadResource = {
  id: "thread-1",
  name: null,
  preview: "hello",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "D:/work/alpha",
  turns: [],
};

const pptProRequest: PptProStartRequest = {
  mode: "create",
  scenario: "investmentCommittee",
  focuses: ["competitiveLandscape"],
  pages: { type: "adaptive" },
  template: { type: "smartDesign", surface: "auto" },
  referenceFileIds: [],
  otherRequirements: "突出结论",
};

function structuredFailure(code: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message: `${code} message`,
    action: `${code} action`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `${code}_raw`,
      rawMessage: `${code} diagnostic`,
      rawAction: `${code} diagnostic action`,
    },
  });
}


function diagnostics(architecture: "x64" | "arm64" = "x64"): RuntimeDiagnosticResource {
  return {
    runtime: "catalyst-app-server",
    apiVersion: "v1",
    privateProtocolVersion: 36,
    productState: "ready",
    platform: "windows",
    architecture,
    checks: [
      { id: "localApi", status: "pass", code: "local_api_ready" },
      { id: "privateProtocol", status: "pass", code: "private_protocol_ready" },
    ],
  };
}

type ClientOverrides = Omit<Partial<LocalApiClient>, "selectedChannel" | "researchRepository"> & {
  selectedChannel?: {
    [K in keyof SelectedChannelClients]?: Partial<SelectedChannelClients[K]>;
  };
  researchRepository?: {
    brokerReports?: Partial<ResearchRepositoryClients["brokerReports"]>;
  };
};

function client(overrides: ClientOverrides = {}): LocalApiClient {
  const wechat = {
    listWechatSubscriptionOperations: vi.fn(async () => ({ data: [] })),
    readWechatHubMemberships: vi.fn(async () => ({
      data: [],
      quota: { used: 0, limit: 20 },
    })),
    readWechatSubscriptionQuota: vi.fn(async () => ({ used: 0, limit: 20 })),
    listWechatSubscriptionNotifications: vi.fn(async () => ({ data: [] })),
    readWechatArticleRefreshStatus: vi.fn(async () => ({
      status: "idle" as const, phase: null, completed: 0, total: 0,
      summary: null, errorCode: null,
    })),
    ...overrides.selectedChannel?.wechat,
  } as SelectedChannelClients["wechat"];
  const brokerReports = {
    history: vi.fn(async () => ({ data: [], nextCursor: null, source: "localHistory" as const })),
    recent: vi.fn(async () => ({
      data: [],
      nextCursor: null,
      source: "localHistory" as const,
    })),
    refresh: vi.fn(async () => ({ acquired: 0, nextCursor: null, source: "cloud" as const })),
    loadMore: vi.fn(async () => ({ data: [], nextCursor: null, source: "cloud" as const })),
    search: vi.fn(async () => ({ data: [], nextCursor: null, source: "cloud" as const })),
    download: vi.fn(),
    markRead: vi.fn(),
    contentSource: vi.fn(),
    ...overrides.researchRepository?.brokerReports,
  } as ResearchRepositoryClients["brokerReports"];
  const { researchRepository: _research, selectedChannel: _selected, ...root } = overrides;
  return {
    bootstrap: vi.fn(async () => ({
      apiVersion: "v1" as const,
      serviceInstanceId: "service-1",
      state: "ready" as const,
      privateProtocolVersion: 36,
    })),
    snapshot: vi.fn(async () => snapshot),
    listCapabilities: vi.fn(async () => ({ data: [] })),
    listProviders: vi.fn(async () => ({
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [{ id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false }],
      }],
      searchServices: [],
    })),
    listCredentials: vi.fn(async () => ({ data: [] })),
    storeCredential: vi.fn(async () => ({ status: "verified" as const })),
    revalidateCredential: vi.fn(async () => ({ status: "verified" as const })),
    deleteCredential: vi.fn(async () => ({ deleted: true })),
    readAutoCompactSettings: vi.fn(async () => ({
      enabled: true,
      thresholdTokens: 80_000,
      scope: "total" as const,
    })),
    readAccountUsage: vi.fn(async () => ({
      rateLimits: {
        status: "available" as const,
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_783_651_200 },
        secondary: null,
      },
      tokenUsage: { status: "available" as const, lifetimeTokens: 0 },
      points: { status: "unavailable" as const },
    })),
    readSettings: vi.fn(async () => ({
      revision: 1,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: {
        approvalPolicy: "onRequest" as const,
        sandbox: "workspaceWrite" as const,
      },
    })),
    updateSettings: vi.fn(),
    readRuntimeDiagnostics: vi.fn(async () => diagnostics()),
    readMeetingTranscription: vi.fn(async () => ({
      sessionId: null,
      source: null,
      state: "idle" as const,
      elapsedMs: 0,
      segments: [],
      transcriptPath: null,
      errorCode: null,
    })),
    startMeetingTranscription: vi.fn(),
    stopMeetingTranscription: vi.fn(),
    listAutomations: vi.fn(async () => ({ data: [] })),
    listAutomationPage: vi.fn(async () => ({
      representation: "page.v1" as const, data: [], nextCursor: null,
    })),
    listAutomationMutationRecoveries: vi.fn(async () => ({ data: [] })),
    acknowledgeAutomationMutationRecovery: vi.fn(async () => {}),
    acknowledgeAutomationMutationDelivery: vi.fn(async () => {}),
    transferStation: {
      list: vi.fn(async () => ({ items: [] })),
      add: vi.fn(async () => ({ items: [] })),
      remove: vi.fn(async () => ({ items: [] })),
      clear: vi.fn(async () => ({ items: [] })),
      resolve: vi.fn(),
      retry: vi.fn(async () => ({ items: [] })),
    },
    listThreads: vi.fn(async () => ({
      representation: "summary.v1" as const, data: [thread], nextCursor: null,
    })),
    listThreadMetadata: vi.fn(async () => ({
      data: [{ threadId: thread.id, pinned: false }],
    })),
    listInteractions: vi.fn(async () => ({ data: [] })),
    readIntegrationCatalog: vi.fn(async () => ({ skills: [], plugins: [] })),
    readIntegrationMcp: vi.fn(async () => ({ servers: [], stdioRecipes: [] })),
    readThreadSkillDefaults: vi.fn(async (threadId: string) => ({
      threadId,
      revision: 0,
      skills: [],
    })),
    readThreadPluginGrants: vi.fn(async (threadId: string) => ({
      threadId,
      revision: 0,
      grants: [],
    })),
    listProjects: vi.fn(async () => ({
      data: [{
        id: "project-1",
        name: "Alpha",
        root: "D:/work/alpha",
        createdAt: 1,
        updatedAt: 2,
      }],
    })),
    listTasks: vi.fn(async () => ({
      data: [{
        id: "task-1",
        projectId: "project-1",
        parentTaskId: null,
        title: "Research",
        archivedAt: null,
        createdAt: 3,
        updatedAt: 4,
      }],
    })),
    readPlacement: vi.fn(async () => ({
      threadId: "thread-1",
      target: { type: "task", projectId: "project-1", taskId: "task-1" },
      revision: 5,
      updatedAt: 6,
    })),
    listFiles: vi.fn(async (target, query = {}) => ({
      rootKey: target.type === "project"
        ? `project:${target.projectId}`
        : `thread:${target.threadId}`,
      directory: query.directory ?? "",
      entries: [],
      newEntries: [],
      nextOffset: null,
      revision: "revision-1",
    })),
    readFileInvalidations: vi.fn(async (target) => ({
      rootKey: target.type === "project"
        ? `project:${target.projectId}`
        : `thread:${target.threadId}`,
      revision: 0,
      changedPaths: [],
      fullRescan: false,
    })),
    searchFiles: vi.fn(async (_target, query) => ({
      query,
      matches: [],
    })),
    selectedChannel: {
      followedCompanies: {
        ...overrides.selectedChannel?.followedCompanies,
      } as SelectedChannelClients["followedCompanies"],
      rss: { ...overrides.selectedChannel?.rss } as SelectedChannelClients["rss"],
      wechat,
    },
    researchRepository: { brokerReports },
    createEventSocket: vi.fn(),
    ...root,
  } as unknown as LocalApiClient;
}

const wechatCatalog = {
  categories: [{
    categoryId: "wechat-uncategorized", serverCategoryId: null, serverName: null,
    displayName: "未分类", origin: "system" as const, localSortOrder: 0, hidden: false,
  }],
  accounts: [],
};

// 产品事件分发：证明已应用事件只交给对应产品入口、报告不参与全局 hydrate；分发/懒加载接线变化触发。
describe("WorkbenchCommands broker reports", () => {
  it("delegates one applied event batch to each product command entry", () => {
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client(), store);
    const selectedChannel = vi.spyOn(commands.selectedChannel, "acceptAppliedEvents")
      .mockImplementation(() => undefined);
    const researchRepository = vi.spyOn(
      commands.researchRepository,
      "acceptAppliedEvents",
    ).mockImplementation(() => undefined);
    const events = [
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 1,
        kind: "selectedChannel.wechat.updated",
        payload: {},
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 2,
        kind: "researchRepository.brokerReports.updated",
        payload: {},
      },
    ];

    commands.acceptEvents(events);

    expect(selectedChannel).toHaveBeenCalledOnce();
    expect(selectedChannel).toHaveBeenCalledWith(events);
    expect(researchRepository).toHaveBeenCalledOnce();
    expect(researchRepository).toHaveBeenCalledWith(events);
  });

  it("does not load broker reports during Local Backend hydration", async () => {
    const recent = vi.fn();
    const refresh = vi.fn();
    const history = vi.fn();
    const store = createWorkbenchStore();
    const api = client({
      researchRepository: { brokerReports: { history, recent, refresh } },
    });
    const commands = new WorkbenchCommands(api, store);

    await commands.hydrate();

    expect(recent).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

// 精选频道隔离：证明子控制器独立、epoch 失效及 mutation gate 不污染会话；频道 facade/账号重置变化触发。
describe("WorkbenchCommands selected channel", () => {
  it("exposes independent WeChat and followed-company controllers", () => {
    const commands = new WorkbenchCommands(client(), createWorkbenchStore());
    expect(commands.selectedChannel.wechat).toBeDefined();
    expect(commands.selectedChannel.followedCompanies).toBeDefined();
    expect("loadWechatChannel" in commands).toBe(false);
  });

  it("keeps followed-company state when the WeChat controller resets", () => {
    const store = createWorkbenchStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          dataVersion: 11,
        },
      },
    }));
    const followedCompanies = store.getState().selectedChannel.followedCompanies;
    const commands = new WorkbenchCommands(client(), store);

    commands.selectedChannel.wechat.reset();

    expect(store.getState().selectedChannel.followedCompanies).toBe(followedCompanies);
    expect(store.getState().selectedChannel.followedCompanies.dataVersion).toBe(11);
  });

  it("keeps selected channel lazy and loads it only on explicit entry", async () => {
    const readWechatCatalog = vi.fn(async () => wechatCatalog);
    const listWechatArticles = vi.fn(async () => ({ data: [], nextOffset: null }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      selectedChannel: { wechat: { readWechatCatalog, listWechatArticles } },
    }), store);

    await commands.hydrate();
    expect(readWechatCatalog).not.toHaveBeenCalled();
    expect(listWechatArticles).not.toHaveBeenCalled();

    await commands.selectedChannel.wechat.load();
    expect(readWechatCatalog).toHaveBeenCalledOnce();
    expect(listWechatArticles).toHaveBeenCalledWith(
      { offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalog: wechatCatalog,
      articles: [],
      catalogStatus: "ready",
      articlesStatus: "ready",
    });
  });

  it("soft-invalidates followed-company work across a same-service hydrate", async () => {
    const company = {
      unifiedSocialCreditCode: "91310000677833266F",
      name: "可见企业",
      status: "存续",
      followed: false,
      followedAtMs: 1,
      unfollowedAtMs: 2,
      updatedAtMs: 3,
    };
    const pendingRead = deferred<{ data: typeof company[]; nextOffset: null; total: number }>();
    const pendingMutation = deferred<{ searchSessionId: string; groups: [] }>();
    let pendingSignal: AbortSignal | undefined;
    const listFollowedCompanies = vi.fn((query, signal?: AbortSignal) => {
      if (listFollowedCompanies.mock.calls.length === 1) {
        return Promise.resolve({ data: [company], nextOffset: null, total: 1 });
      }
      if (listFollowedCompanies.mock.calls.length === 2) {
        pendingSignal = signal;
        signal?.addEventListener("abort", () => {
          pendingRead.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return pendingRead.promise;
      }
      return Promise.resolve({ data: [company], nextOffset: null, total: 1 });
    });
    const listFollowedCompanyEvents = vi.fn(async () => ({
      data: [], nextOffset: null, total: 0,
    }));
    const mutationRequestIds: string[] = [];
    const searchFollowedCompanies = vi.fn((_lines, requestId: string) => {
      mutationRequestIds.push(requestId);
      return mutationRequestIds.length === 1
        ? pendingMutation.promise
        : Promise.resolve({ searchSessionId: "search-replay", groups: [] });
    });
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    let requestSequence = 0;
    const commands = new WorkbenchCommands(client({
      selectedChannel: { followedCompanies: {
        listFollowedCompanies,
        listFollowedCompanyEvents,
        searchFollowedCompanies,
        readFollowedCompaniesOverview: vi.fn(async () => ({
          followedCompanyCount: 1, latestRunEventCount: 0, attentionEventCount: 0,
          needsAttentionCompanyCount: 0, lastUpdateAtMs: 3,
        })),
        readFollowedCompaniesUpdateStatus: vi.fn(async () => ({
          status: "idle" as const, runId: null, totalCompanies: 0, completedCompanies: 0,
          currentCompanyName: null, currentModule: null, stopRequested: false,
          errorCode: null, startedAtMs: null, finishedAtMs: null,
        })),
      } },
    }), store, (prefix) => `${prefix}-${++requestSequence}`);
    const companyQuery = { followed: false, limit: 25 };
    const eventQuery = {
      creditCode: company.unifiedSocialCreditCode,
      module: "shareholders" as const,
      limit: 10,
    };
    await commands.selectedChannel.followedCompanies.loadCompanies(companyQuery);
    await commands.selectedChannel.followedCompanies.loadEvents(eventQuery);
    const read = commands.selectedChannel.followedCompanies.loadCompanies(companyQuery);
    void read.catch(() => undefined);
    const mutation = commands.selectedChannel.followedCompanies.search(["示例"]);

    const hydration = commands.hydrate();

    expect(pendingSignal?.aborted).toBe(true);
    expect(store.getState().selectedChannel.followedCompanies.reads.companies)
      .toEqual({ status: "idle", failure: null });
    expect(store.getState().selectedChannel.followedCompanies.mutations.search)
      .toEqual({ active: null, failure: null });
    expect(store.getState().selectedChannel.followedCompanies.companies).toEqual([company]);
    await hydration;
    await expect(read).rejects.toMatchObject({ name: "AbortError" });

    pendingMutation.resolve({ searchSessionId: "search-original", groups: [] });
    await mutation;
    await commands.selectedChannel.followedCompanies.search(["示例"]);
    expect(mutationRequestIds[1]).toBe(mutationRequestIds[0]);
    await commands.selectedChannel.followedCompanies.handleUpdated();
    expect(listFollowedCompanies).toHaveBeenLastCalledWith(
      { ...companyQuery, offset: 0 }, expect.any(AbortSignal),
    );
    expect(listFollowedCompanyEvents).toHaveBeenLastCalledWith(
      { ...eventQuery, offset: 0 }, expect.any(AbortSignal),
    );

  });

  it("hard-resets followed-company query and replay identity when hydrate changes service", async () => {
    const mutationRequestIds: string[] = [];
    const searchFollowedCompanies = vi.fn(async (_lines, requestId: string) => {
      mutationRequestIds.push(requestId);
      if (mutationRequestIds.length === 1) {
        throw new LocalApiError(503, { code: "search_failed", message: "failed" });
      }
      return { searchSessionId: "search-new-service", groups: [] };
    });
    const listFollowedCompanies = vi.fn(async () => ({ data: [], nextOffset: null, total: 0 }));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    let requestSequence = 0;
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        serviceInstanceId: "service-2",
        state: "ready" as const,
        privateProtocolVersion: 36,
      })),
      selectedChannel: { followedCompanies: {
        listFollowedCompanies,
        listFollowedCompanyEvents: vi.fn(async () => ({ data: [], nextOffset: null, total: 0 })),
        searchFollowedCompanies,
        readFollowedCompaniesOverview: vi.fn(async () => ({
          followedCompanyCount: 0, latestRunEventCount: 0, attentionEventCount: 0,
          needsAttentionCompanyCount: 0, lastUpdateAtMs: null,
        })),
        readFollowedCompaniesUpdateStatus: vi.fn(async () => ({
          status: "idle" as const, runId: null, totalCompanies: 0, completedCompanies: 0,
          currentCompanyName: null, currentModule: null, stopRequested: false,
          errorCode: null, startedAtMs: null, finishedAtMs: null,
        })),
      } },
    }), store, (prefix) => `${prefix}-${++requestSequence}`);

    await commands.selectedChannel.followedCompanies.loadCompanies({
      followed: false, limit: 25,
    });
    await expect(commands.selectedChannel.followedCompanies.search(["示例"]))
      .rejects.toMatchObject({ code: "search_failed" });
    await commands.hydrate();

    expect(store.getState().selectedChannel.followedCompanies.companies).toEqual([]);
    expect(store.getState().selectedChannel.followedCompanies.mutations.search)
      .toEqual({ active: null, failure: null });
    await commands.selectedChannel.followedCompanies.search(["示例"]);
    expect(mutationRequestIds[1]).not.toBe(mutationRequestIds[0]);
    await commands.selectedChannel.followedCompanies.handleUpdated();
    expect(listFollowedCompanies).toHaveBeenLastCalledWith(
      { followed: true, limit: 50, offset: 0 }, expect.any(AbortSignal),
    );
  });

  it("drops selected channel responses after account or service epoch changes", async () => {
    const pending = deferred<typeof wechatCatalog>();
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      selectedChannel: { wechat: {
        readWechatCatalog: vi.fn(() => pending.promise),
        listWechatArticles: vi.fn(async () => ({ data: [], nextOffset: null })),
      } },
    }), store);

    const load = commands.selectedChannel.wechat.load();
    store.setState({
      account: { authenticated: false, access: "signedOut", capabilities: [] },
      serviceInstanceId: "service-2",
    });
    pending.resolve(wechatCatalog);
    await load;

    expect(store.getState().selectedChannel.wechat.catalog).toBeNull();
    expect(store.getState().selectedChannel.wechat.catalogStatus).not.toBe("ready");
  });

  it("tracks selected channel mutation errors without changing conversation error", async () => {
    const failure = new LocalApiError(503, {
      code: "selected_channel_unavailable",
      message: "Unavailable",
    });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      failure: structuredFailure("conversation_error"),
    });
    const commands = new WorkbenchCommands(client({
      selectedChannel: { wechat: {
        createWechatCategory: vi.fn(async () => { throw failure; }),
      } },
    }), store);

    // The wechat controller presents selected_channel_unavailable with a localized message;
    // the original error object is intentionally not rethrown.
    await expect(commands.selectedChannel.wechat.createCategory("分类")).rejects.toMatchObject({
      status: 503,
      code: "selected_channel_unavailable",
      message: "微信公众号功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    });

    expect(store.getState().selectedChannel.wechat).toMatchObject({
      catalogMutation: null,
      catalogMutationFailure: { code: "selected_channel_unavailable" },
    });
    expect(store.getState().failure?.code).toBe("conversation_error");
  });

  it("rejects a second selected channel mutation while the first remains in flight", async () => {
    const pending = deferred<typeof wechatCatalog>();
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const createWechatCategory = vi.fn(() => pending.promise);
    const commands = new WorkbenchCommands(client({
      selectedChannel: { wechat: { createWechatCategory } },
    }), store);

    const first = commands.selectedChannel.wechat.createCategory("分类一");
    await expect(commands.selectedChannel.wechat.createCategory("分类二")).rejects.toMatchObject({
      code: "request_in_flight",
    });
    expect(store.getState().selectedChannel.wechat.catalogMutation).toBe("category.create:分类一");

    pending.resolve(wechatCatalog);
    await first;
    expect(store.getState().selectedChannel.wechat.catalogMutation).toBeNull();
    expect(createWechatCategory).toHaveBeenCalledOnce();
  });

  it("keeps membership mutations available while automatic synchronization is running", async () => {
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        wechat: {
          ...state.selectedChannel.wechat,
          refreshStatus: {
            status: "running", phase: "feeds", completed: 0, total: 1,
            summary: null, errorCode: null,
          },
        },
      },
    }));
    const setWechatSubscription = vi.fn(async () => wechatCatalog);
    const setAllWechatSubscriptions = vi.fn(async () => wechatCatalog);
    const commands = new WorkbenchCommands(client({
      selectedChannel: { wechat: { setWechatSubscription, setAllWechatSubscriptions } },
    }), store);

    await commands.selectedChannel.wechat.setSubscription("account-1", {
      subscribed: false, clearHistory: false,
    });
    await commands.selectedChannel.wechat.setAllSubscriptions({
      subscribed: false, clearHistory: false,
    });
    expect(setWechatSubscription).toHaveBeenCalledOnce();
    expect(setAllWechatSubscriptions).toHaveBeenCalledOnce();
  });
});

// 打开会话：证明 read-back 与已加载 live items 合并、退役模型迁移失败仍可打开；打开/模型迁移接线变化触发。
describe("WorkbenchCommands thread opening", () => {
  it("reads authority while preserving fold-owned live items on reopen", async () => {
    const store = createWorkbenchStore();
    const liveThread: ThreadResource = {
      ...thread,
      model: "deepseek/deepseek-v4-pro",
      turns: [{
        id: "turn-active",
        state: "inProgress",
        items: [{
          id: "reasoning-1",
          kind: "reasoning",
          state: "streaming",
          reasoningContent: ["still visible"],
        }],
      }],
    };
    const sparseThread: ThreadResource = {
      ...liveThread,
      turns: [{ id: "turn-active", state: "inProgress", items: [] }],
    };
    store.setState({
      activeThreadId: "another-thread",
      threadOrder: [liveThread.id],
      threads: { [liveThread.id]: liveThread },
    });
    const readThreadHistory = vi.fn(async () => threadHistoryPage(sparseThread));
    const commands = new WorkbenchCommands(client({ readThreadHistory }), store);

    const reopened = await commands.openThread(liveThread.id);

    expect(readThreadHistory).toHaveBeenCalledWith(liveThread.id);
    expect(reopened).toBe(sparseThread);
    expect(store.getState().threads[liveThread.id].turns[0].items).toEqual(
      liveThread.turns[0].items,
    );
  });

  // `thread/resume` is the response that exposes a thread's model, so opening one is where a model
  // removed from Runtime's current catalog can be recognised and migrated to the current default.
  describe("retired model migration on open", () => {
    const catalog = {
      defaultModel: "qwen/qwen3.7-plus",
      modelProviders: [
        {
          id: "qwen",
          displayName: "Qwen",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [
            { id: "qwen/qwen3.7-plus", displayName: "Qwen3.7 Plus", reserved: false },
            { id: "qwen/qwen3.8-max", displayName: "Qwen3.8 Max", reserved: false },
          ],
        },
        {
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [
            { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
            {
              id: "deepseek/deepseek-v4-flash-vision-exp",
              displayName: "V4 Flash Vision Experimental",
              reserved: false,
            },
          ],
        },
        {
          id: "openai",
          displayName: "OpenAI",
          selectable: true,
          credentialStatus: "managed" as const,
          models: [{ id: "openai/gpt-5.6-sol", displayName: "GPT-5.6 Sol", reserved: true }],
        },
      ],
      searchServices: [],
    };

    function storeWithCatalog() {
      const store = createWorkbenchStore();
      store.setState({
        account: active,
        rootState: "ready",
        catalogStatus: "ready",
        providerCatalog: catalog,
        selectedModelId: "qwen/qwen3.7-plus",
      });
      return store;
    }

    it("moves a retired Qwen 3.7 Max Thread onto Runtime's default", async () => {
      const resumed = { ...thread, model: "qwen/qwen3.7-max" };
      const migrated = { ...thread, model: "qwen/qwen3.7-plus" };
      const readThreadHistory = vi.fn(async () => threadHistoryPage(resumed));
      const updateThreadModel = vi.fn(async () => migrated);
      const store = storeWithCatalog();
      const commands = new WorkbenchCommands(
        client({ readThreadHistory, updateThreadModel }),
        store,
      );

      const opened = await commands.openThread(thread.id);

      expect(updateThreadModel).toHaveBeenCalledWith(
        thread.id,
        "qwen/qwen3.7-plus",
        "high",
        expect.anything(),
      );
      expect(opened.model).toBe("qwen/qwen3.7-plus");
    });

    it("leaves a reserved-model Thread alone", async () => {
      // PPT Pro fixes its model on purpose; migrating one changes what a deck renders with.
      const resumed = { ...thread, model: "openai/gpt-5.6-sol" };
      const readThreadHistory = vi.fn(async () => threadHistoryPage(resumed));
      const updateThreadModel = vi.fn(async () => resumed);
      const store = storeWithCatalog();
      const commands = new WorkbenchCommands(
        client({ readThreadHistory, updateThreadModel }),
        store,
      );

      const opened = await commands.openThread(thread.id);

      expect(updateThreadModel).not.toHaveBeenCalled();
      expect(opened.model).toBe("openai/gpt-5.6-sol");
    });

    it("leaves a Thread already on an offered model alone", async () => {
      const resumed = { ...thread, model: "qwen/qwen3.8-max" };
      const readThreadHistory = vi.fn(async () => threadHistoryPage(resumed));
      const updateThreadModel = vi.fn(async () => resumed);
      const store = storeWithCatalog();
      const commands = new WorkbenchCommands(
        client({ readThreadHistory, updateThreadModel }),
        store,
      );

      const opened = await commands.openThread(thread.id);

      expect(updateThreadModel).not.toHaveBeenCalled();
      expect(opened.model).toBe("qwen/qwen3.8-max");
    });

    it("still opens the Thread when the migration fails", async () => {
      // Failing the open over a migration would leave the conversation unreachable.
      const resumed = { ...thread, model: "legacy/retired-model" };
      const readThreadHistory = vi.fn(async () => threadHistoryPage(resumed));
      const updateThreadModel = vi.fn(async () => {
        throw new Error("offline");
      });
      const store = storeWithCatalog();
      const commands = new WorkbenchCommands(
        client({ readThreadHistory, updateThreadModel }),
        store,
      );

      const opened = await commands.openThread(thread.id);

      expect(updateThreadModel).toHaveBeenCalled();
      expect(opened.model).toBe("legacy/retired-model");
    });
  });
});

// Turn 终态恢复：证明中断/补读终态阻止后续误 steer；中断和终态补偿变化触发。
// 补偿 case 自有 fake clock 并在 finally 恢复；不证明真实 Runtime 会发出相同通知。
describe("WorkbenchCommands pending steers", () => {
  it("marks a successfully interrupted turn terminal before a follow-up can steer it", async () => {
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: thread.id,
      threadOrder: [thread.id],
      threads: {
        [thread.id]: {
          ...thread,
          turns: [{ id: "turn-active", state: "inProgress", items: [] }],
        },
      },
    });
    const interruptTurn = vi.fn(async () => undefined);
    const commands = new WorkbenchCommands(client({ interruptTurn }), store);

    await commands.interruptTurn(thread.id, "turn-active");

    expect(store.getState().threads[thread.id]?.turns[0]?.state).toBe("interrupted");
  });

  it("treats interrupting an already-finished turn as idempotent and refreshes it", async () => {
    const store = createWorkbenchStore();
    const running = {
      ...thread,
      turns: [{ id: "turn-active", state: "inProgress" as const, items: [] }],
    };
    const completed = {
      ...thread,
      turns: [{ id: "turn-active", state: "completed" as const, items: [] }],
    };
    store.setState({
      activeThreadId: thread.id,
      threadOrder: [thread.id],
      threads: { [thread.id]: running },
    });
    const interruptTurn = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "turn_no_active",
        message: "There is no active turn.",
      });
    });
    const readThreadHistory = vi.fn(async () => threadHistoryPage(completed));
    const commands = new WorkbenchCommands(client({ interruptTurn, readThreadHistory }), store);

    await expect(commands.interruptTurn(thread.id, "turn-active")).resolves.toBeUndefined();

    expect(readThreadHistory).toHaveBeenCalledWith(thread.id);
    expect(store.getState().threads[thread.id]?.turns[0]?.state).toBe("completed");
  });

  it("confirms terminal state after the final agent message when completion delivery is missed", async () => {
    vi.useFakeTimers();
    try {
      const store = createWorkbenchStore();
      const running = {
        ...thread,
        turns: [{
          id: "turn-active",
          state: "inProgress" as const,
          items: [
            {
              id: "reasoning-1",
              kind: "reasoning" as const,
              state: "completed" as const,
              reasoningContent: ["checked the workspace"],
            },
            {
              id: "command-1",
              kind: "commandExecution" as const,
              state: "completed" as const,
              command: "Get-Location",
              output: "D:\\workspace",
            },
            {
              id: "answer",
              kind: "agentMessage" as const,
              state: "completed" as const,
              text: "done",
            },
          ],
        }],
      };
      const completed = {
        ...thread,
        turns: [{
          id: "turn-active",
          state: "completed" as const,
          completedAt: 10,
          items: [running.turns[0].items[2]],
        }],
      };
      // Fold-driven: the running turn is built from incremental item events (seeded here directly),
      // and a `thread.updated` tick triggers the terminal-confirmation heuristic when the turn looks
      // done (final agentMessage completed) but never received turn/completed.
      store.setState({
        activeThreadId: thread.id,
        threadOrder: [thread.id],
        threads: { [thread.id]: running },
      });
      const readThreadHistory = vi.fn(async () => threadHistoryPage(completed));
      const commands = new WorkbenchCommands(client({ readThreadHistory }), store);

      commands.acceptEvent({
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "thread.updated",
        payload: running,
      });
      await vi.advanceTimersByTimeAsync(250);

      expect(readThreadHistory).toHaveBeenCalledWith(thread.id);
      expect(store.getState().threads[thread.id]?.turns[0]?.state).toBe("completed");
      expect(store.getState().threads[thread.id]?.turns[0]?.items.map((item) => item.id)).toEqual([
        "reasoning-1",
        "command-1",
        "answer",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });



});



describe("WorkbenchCommands workspace", () => {
  // 失败归属：证明根、Provider/settings、Integration、history 和命令各自保留完整失败；错误映射/owner 接线变化触发。
  it("retains the full root failure from a runtime hydration rejection", async () => {
    const failure = structuredFailure("runtime_bootstrap_failed");
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => { throw failure; }),
    }), store);

    await expect(commands.hydrate()).rejects.toBe(failure);

    expect(store.getState().failure).toMatchObject({
      code: failure.code,
      message: failure.message,
      action: failure.action,
      diagnostic: failure.diagnostic,
    });
  });

  it("retains full Provider catalog failures without changing the shell failure", async () => {
    const failure = structuredFailure("provider_catalog_failed");
    const rootFailure = structuredFailure("existing_shell_failure");
    const store = createWorkbenchStore();
    store.setState({ account: active, failure: rootFailure });
    const commands = new WorkbenchCommands(client({
      listProviders: vi.fn(async () => { throw failure; }),
    }), store);

    await commands.refreshCatalog();

    expect(store.getState().catalogFailure).toMatchObject({
      code: failure.code,
      message: failure.message,
      action: failure.action,
      diagnostic: failure.diagnostic,
    });
    expect(store.getState().failure).toBe(rootFailure);
  });

  it("retains full settings and runtime diagnostics failures in separate lanes", async () => {
    const settingsFailure = structuredFailure("settings_update_failed");
    const diagnosticsFailure = structuredFailure("runtime_diagnostics_failed");
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const commands = new WorkbenchCommands(client({
      updateSettings: vi.fn(async () => { throw settingsFailure; }),
      readRuntimeDiagnostics: vi.fn(async () => { throw diagnosticsFailure; }),
    }), store);

    await expect(commands.updateSettings({
      expectedRevision: 1,
      appearance: { theme: "catalyst", language: "zh-CN" },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      confirmDangerousAccess: false,
    })).rejects.toBe(settingsFailure);
    await expect(commands.refreshRuntimeDiagnostics()).rejects.toBe(diagnosticsFailure);

    expect(store.getState().settingsFailure).toMatchObject({
      code: settingsFailure.code,
      message: settingsFailure.message,
      action: settingsFailure.action,
      diagnostic: settingsFailure.diagnostic,
    });
    expect(store.getState().runtimeDiagnosticsFailure).toMatchObject({
      code: diagnosticsFailure.code,
      message: diagnosticsFailure.message,
      action: diagnosticsFailure.action,
      diagnostic: diagnosticsFailure.diagnostic,
    });
  });

  it("retains the full Automation refresh failure", async () => {
    const failure = structuredFailure("automation_refresh_failed");
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      listAutomationPage: vi.fn(async () => { throw failure; }),
    }), store);

    await expect(commands.refreshAutomations()).rejects.toBe(failure);

    expect(store.getState().automation.failure).toMatchObject({
      code: failure.code,
      message: failure.message,
      action: failure.action,
      diagnostic: failure.diagnostic,
    });
  });

  it("retains full Integration mutation failures only in the mutation lane", async () => {
    const failure = structuredFailure("integration_install_failed");
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      installPlugin: vi.fn(async () => { throw failure; }),
    }), store);

    await expect(commands.installPlugin("calendar")).rejects.toBe(failure);

    expect(store.getState().integration.mutations["plugin:calendar"]).toMatchObject({
      status: "failed",
      failure: {
        code: failure.code,
        message: failure.message,
        action: failure.action,
        diagnostic: failure.diagnostic,
      },
    });
    expect(store.getState().failure).toBeNull();
  });

  it("retains the full placement conflict after refreshing placement authority", async () => {
    const failure = structuredFailure("placement_revision_conflict");
    const target: PlacementTarget = { type: "projectRoot", projectId: "project-1" };
    const store = createWorkbenchStore();
    store.setState({
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "temporary" },
          revision: 1,
          updatedAt: 1,
        },
      },
    });
    const commands = new WorkbenchCommands(client({
      movePlacement: vi.fn(async () => { throw failure; }),
      readPlacement: vi.fn(async () => ({
        threadId: "thread-1",
        target: { type: "temporary" as const },
        revision: 2,
        updatedAt: 2,
      })),
    }), store);

    await expect(commands.movePlacement("thread-1", target)).rejects.toBe(failure);

    expect(store.getState().placementFailure).toMatchObject({
      code: failure.code,
      message: failure.message,
      action: failure.action,
      diagnostic: failure.diagnostic,
    });
    expect(store.getState().failure).toBeNull();
  });

  it("retains the full history rerun failure only in the partial lane", async () => {
    const failure = structuredFailure("history_fork_failed");
    const source = historicalThread();
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });
    const commands = new WorkbenchCommands(client({
      forkThread: vi.fn(async () => { throw failure; }),
    }), store);

    await expect(commands.rerunFromMessage("source", "user-2")).rejects.toBe(failure);

    expect(store.getState().historyRerunBySource.source.failure).toMatchObject({
      code: failure.code,
      message: failure.message,
      action: failure.action,
      diagnostic: failure.diagnostic,
    });
    expect(store.getState().failure).toBeNull();
  });

  it("retains full Thread lifecycle and Turn command failures", async () => {
    const lifecycleFailure = structuredFailure("thread_rename_failed");
    const turnFailure = structuredFailure("turn_start_failed");
    const renameThread = vi.fn(async () => { throw lifecycleFailure; });
    const startTurn = vi.fn(async () => { throw turnFailure; });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ renameThread, startTurn }), store);

    await expect(commands.renameThread("thread-1", "Renamed")).rejects.toBe(lifecycleFailure);
    expect(store.getState().failure).toMatchObject({
      code: lifecycleFailure.code,
      message: lifecycleFailure.message,
      action: lifecycleFailure.action,
      diagnostic: lifecycleFailure.diagnostic,
    });

    await expect(commands.startTurn("thread-1", {
      prompt: "Hello",
      explicitSkills: [],
      externalCapabilities: [],
    })).rejects.toBe(turnFailure);
    expect(store.getState().failure).toMatchObject({
      code: turnFailure.code,
      message: turnFailure.message,
      action: turnFailure.action,
      diagnostic: turnFailure.diagnostic,
    });
  });

  // 项目生命周期：证明重命名/重连保留项目关系，归档覆盖已放置会话；项目与 Thread owner 协同变化触发。
  it("renames a registered project without dropping its conversation groups", async () => {
    const renamed = {
      id: "project-1",
      name: "Renamed Alpha",
      root: "D:/work/alpha",
      createdAt: 1,
      updatedAt: 3,
    };
    const openProject = vi.fn(async () => renamed);
    const store = createWorkbenchStore();
    const task = {
      id: "task-1",
      projectId: "project-1",
      parentTaskId: null,
      title: "Research",
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    } satisfies TaskResource;
    store.setState({
      projects: {
        "project-1": { ...renamed, name: "Alpha", updatedAt: 2 },
      },
      projectOrder: ["project-1"],
      tasksByProject: { "project-1": [task] },
    });
    const commands = new WorkbenchCommands(client({ openProject }), store, () => "rename-1");

    await commands.renameProject("project-1", " Renamed Alpha ");

    expect(openProject).toHaveBeenCalledWith({
      id: "project-1",
      name: "Renamed Alpha",
      root: "D:/work/alpha",
    }, "rename-1");
    expect(store.getState().projects["project-1"]).toEqual(renamed);
    expect(store.getState().tasksByProject["project-1"]).toEqual([task]);
  });

  it("relinks an unavailable project without changing its identity or name", async () => {
    const relocated = {
      id: "project-1",
      name: "Alpha",
      root: "D:/relocated/alpha",
      createdAt: 1,
      updatedAt: 3,
    };
    const openProject = vi.fn(async () => relocated);
    const store = createWorkbenchStore();
    store.setState({
      projects: {
        "project-1": { ...relocated, root: "D:/missing/alpha", updatedAt: 2 },
      },
      projectOrder: ["project-1"],
    });
    const commands = new WorkbenchCommands(client({ openProject }), store, () => "relink-1");

    await commands.relinkProject("project-1", "D:/relocated/alpha");

    expect(openProject).toHaveBeenCalledWith({
      id: "project-1",
      name: "Alpha",
      root: "D:/relocated/alpha",
    }, "relink-1");
    expect(store.getState().projects["project-1"]).toEqual(relocated);
  });

  it("archives every active conversation placed in a project", async () => {
    const archiveThread = vi.fn(async () => undefined);
    const store = createWorkbenchStore();
    store.setState({
      threads: {
        "thread-root": { ...thread, id: "thread-root" },
        "thread-task": { ...thread, id: "thread-task" },
        "thread-loose": { ...thread, id: "thread-loose" },
      },
      threadOrder: ["thread-root", "thread-task", "thread-loose"],
      placements: {
        "thread-root": {
          threadId: "thread-root",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 1,
          updatedAt: 1,
        },
        "thread-task": {
          threadId: "thread-task",
          target: { type: "task", projectId: "project-1", taskId: "task-1" },
          revision: 1,
          updatedAt: 1,
        },
        "thread-loose": {
          threadId: "thread-loose",
          target: { type: "temporary" },
          revision: 1,
          updatedAt: 1,
        },
      },
    });
    const commands = new WorkbenchCommands(client({ archiveThread }), store, () => "archive-1");

    await commands.archiveProjectThreads("project-1");

    expect(archiveThread).toHaveBeenCalledTimes(2);
    expect(archiveThread).toHaveBeenNthCalledWith(1, "thread-root", "archive-1");
    expect(archiveThread).toHaveBeenNthCalledWith(2, "thread-task", "archive-1");
    expect(store.getState().threadOrder).toEqual(["thread-loose"]);
  });

  // Catalog hydration：证明默认模型、可选读取不阻塞 ready、过期读取不覆盖新状态；hydrate/catalog gate 变化触发。
  it("hydrates the authoritative catalog and keeps the ready shell when catalog loading fails", async () => {
    const readyStore = createWorkbenchStore();
    const readyCommands = new WorkbenchCommands(client(), readyStore);
    await readyCommands.hydrate();
    await vi.waitFor(() => expect(readyStore.getState().catalogStatus).toBe("ready"));
    expect(readyStore.getState()).toMatchObject({
      rootState: "ready",
      catalogStatus: "ready",
      selectedModelId: "deepseek/deepseek-v4-pro",
    });

    const failedStore = createWorkbenchStore();
    const failedCommands = new WorkbenchCommands(client({
      listProviders: vi.fn(async () => {
        throw new LocalApiError(502, {
          code: "catalog_unavailable",
          message: "Catalog unavailable.",
        });
      }),
    }), failedStore);
    await expect(failedCommands.hydrate()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(failedStore.getState().catalogStatus).toBe("error"));
    expect(failedStore.getState()).toMatchObject({
      rootState: "ready",
      catalogStatus: "error",
      catalogFailure: { code: "catalog_unavailable" },
      selectedModelId: null,
    });
  });

  it("selects Runtime's default model for a fresh conversation", () => {
    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "deepseek/deepseek-v4-pro",
              displayName: "DeepSeek V4 Pro",
              reserved: false,
            }, {
              id: "deepseek/deepseek-v4-flash-vision-exp",
              displayName: "DeepSeek V4 Flash Vision Experimental",
              reserved: false,
            }],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "qwen/qwen3.7-plus",
              displayName: "Qwen3.7 Plus",
              reserved: false,
            }],
          },
        ],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
    });

    const commands = new WorkbenchCommands(client(), store);
    commands.selectDefaultModel();

    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("falls back to a ready ordinary model when Multimodal Flash is unavailable", () => {
    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: "deepseek/deepseek-v4-pro",
            displayName: "DeepSeek V4 Pro",
            reserved: false,
          }],
        }],
        searchServices: [],
      },
      selectedModelId: null,
    });

    const commands = new WorkbenchCommands(client(), store);
    commands.selectDefaultModel();

    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("does not keep initial desktop rendering behind Provider and keychain reads", async () => {
    const providers = deferred<Awaited<ReturnType<LocalApiClient["listProviders"]>>>();
    const listProviders = vi.fn(() => providers.promise);
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ listProviders }), store);
    let hydrated = false;

    const hydration = commands.hydrate().then(() => { hydrated = true; });
    await vi.waitFor(() => expect(listProviders).toHaveBeenCalledOnce());

    expect(hydrated).toBe(true);
    expect(store.getState()).toMatchObject({
      rootState: "ready",
      catalogStatus: "loading",
      selectedModelId: null,
    });

    providers.resolve(providerCatalog("new"));
    await hydration;
    await vi.waitFor(() => expect(store.getState().selectedModelId).toBe("new/new-model"));
  });

  it("keeps only the newest catalog refresh and invalidates it on account loss", async () => {
    const older = deferred<Awaited<ReturnType<LocalApiClient["listProviders"]>>>();
    const listProviders = vi.fn()
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce({
        defaultModel: "new/new-model",
        modelProviders: [{
          id: "new",
          displayName: "New",
          selectable: true,
          credentialStatus: "verified",
          models: [{ id: "new/new-model", displayName: "New Model", reserved: false }],
        }],
        searchServices: [],
      });
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready" });
    const commands = new WorkbenchCommands(client({ listProviders }), store);

    const first = commands.refreshCatalog();
    await vi.waitFor(() => expect(listProviders).toHaveBeenCalledTimes(1));
    await commands.refreshCatalog();
    older.resolve({
      defaultModel: "old/old-model",
      modelProviders: [{
        id: "old",
        displayName: "Old",
        selectable: true,
        credentialStatus: "verified",
        models: [{ id: "old/old-model", displayName: "Old Model", reserved: false }],
      }],
      searchServices: [],
    });
    await first;
    expect(store.getState().selectedModelId).toBe("new/new-model");

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    expect(store.getState()).toMatchObject({
      catalogStatus: "idle",
      providerCatalog: null,
      credentials: [],
      selectedModelId: null,
    });
  });

  it("keeps catalog visible at resync start and rejects a response from the prior hydrate epoch", async () => {
    const stale = deferred<Awaited<ReturnType<LocalApiClient["listProviders"]>>>();
    const listProviders = vi.fn()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce(providerCatalog("new"));
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      providerCatalog: providerCatalog("old"),
      catalogStatus: "ready",
      selectedModelId: "old/old-model",
    });
    const commands = new WorkbenchCommands(client({ listProviders }), store);

    const staleRefresh = commands.refreshCatalog();
    await vi.waitFor(() => expect(listProviders).toHaveBeenCalledOnce());
    const resync = commands.resync(4);

    expect(store.getState()).toMatchObject({
      providerCatalog: providerCatalog("old"),
      credentials: [],
      catalogStatus: "loading",
      selectedModelId: "old/old-model",
    });
    await resync;
    expect(store.getState().selectedModelId).toBe("new/new-model");

    stale.resolve(providerCatalog("stale"));
    await staleRefresh;
    expect(store.getState().selectedModelId).toBe("new/new-model");
  });

  it("invalidates catalog immediately when another resync queues behind an active hydrate", async () => {
    const stale = deferred<Awaited<ReturnType<LocalApiClient["listProviders"]>>>();
    const listProviders = vi.fn()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce(providerCatalog("new"));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({ listProviders }), store);
    const committedModels: string[] = [];
    const unsubscribe = store.subscribe((state) => {
      if (state.selectedModelId) committedModels.push(state.selectedModelId);
    });

    const first = commands.resync(1);
    await vi.waitFor(() => expect(listProviders).toHaveBeenCalledOnce());
    const second = commands.resync(2);
    stale.resolve(providerCatalog("stale"));
    await Promise.all([first, second]);
    unsubscribe();

    expect(committedModels).not.toContain("stale/stale-model");
    expect(committedModels).toContain("new/new-model");
    expect(store.getState().selectedModelId).toBe("new/new-model");
  });

  // Credential 与 epoch：证明锁、失败和幂等意图随账号/service/status 失效且不存秘密值；credential/resync 变化触发。
  it("invalidates the Credential mutation lock during a same-service resync", async () => {
    const stored = deferred<{ status: "verified" }>();
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      storeCredential: vi.fn(() => stored.promise),
    }), store);

    const mutation = commands.storeCredential("deepseek", "credential-sentinel");
    expect(store.getState().credentialMutationByProvider).toEqual({ deepseek: "store" });
    const resync = commands.resync(1);

    expect(store.getState().credentialMutationByProvider).toEqual({});
    stored.resolve({ status: "verified" });
    await expect(mutation).rejects.toMatchObject({ name: "MutationAuthorityChangedError" });
    await resync;
    expect(store.getState().credentialMutationByProvider).toEqual({});
  });

  it("does not let an old service Credential completion clear a new epoch mutation lock", async () => {
    const oldMutation = deferred<{ status: "verified" }>();
    const newMutation = deferred<{ status: "verified" }>();
    const storeCredential = vi.fn()
      .mockImplementationOnce(() => oldMutation.promise)
      .mockImplementationOnce(() => newMutation.promise);
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-old" });
    const commands = new WorkbenchCommands(client({ storeCredential }), store);

    const oldRequest = commands.storeCredential("deepseek", "old-epoch-secret");
    expect(store.getState().credentialMutationByProvider).toEqual({ deepseek: "store" });

    store.setState({
      serviceInstanceId: "service-new",
      credentialMutationByProvider: {},
    });
    const newRequest = commands.storeCredential("deepseek", "new-epoch-secret");
    expect(store.getState().credentialMutationByProvider).toEqual({ deepseek: "store" });

    oldMutation.resolve({ status: "verified" });
    await expect(oldRequest).rejects.toMatchObject({ name: "MutationAuthorityChangedError" });
    expect(store.getState().credentialMutationByProvider).toEqual({ deepseek: "store" });

    newMutation.resolve({ status: "verified" });
    await newRequest;
    expect(store.getState().credentialMutationByProvider).toEqual({});
    expect(JSON.stringify(store.getState())).not.toContain("epoch-secret");
  });

  it("does not let an old Credential success clear the current authority error", async () => {
    const oldMutation = deferred<{ status: "verified" }>();
    const storeCredential = vi.fn()
      .mockImplementationOnce(() => oldMutation.promise)
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "current_authority_failure",
        message: "current failure",
      }));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-old" });
    const commands = new WorkbenchCommands(client({ storeCredential }), store);

    const oldRequest = commands.storeCredential("deepseek", "old-epoch-secret");
    store.setState({
      serviceInstanceId: "service-new",
      credentialMutationByProvider: {},
    });
    await expect(commands.storeCredential("deepseek", "current-epoch-secret"))
      .rejects.toMatchObject({ code: "current_authority_failure" });
    expect(store.getState().failure?.code).toBe("current_authority_failure");

    oldMutation.resolve({ status: "verified" });
    await expect(oldRequest).rejects.toMatchObject({ name: "MutationAuthorityChangedError" });

    expect(store.getState().failure?.code).toBe("current_authority_failure");
  });

  it("does not let Credential success clear an unrelated failure or an old failure overwrite it", async () => {
    const oldMutation = deferred<{ status: "verified" }>();
    const storeCredential = vi.fn()
      .mockImplementationOnce(() => oldMutation.promise)
      .mockResolvedValueOnce({ status: "verified" as const });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-old",
      failure: structuredFailure("prior_error"),
    });
    const commands = new WorkbenchCommands(client({ storeCredential }), store);

    const oldRequest = commands.storeCredential("deepseek", "old-epoch-secret");
    store.setState({
      serviceInstanceId: "service-new",
      credentialMutationByProvider: {},
    });
    await commands.storeCredential("deepseek", "current-epoch-secret");
    expect(store.getState().failure?.code).toBe("prior_error");

    oldMutation.reject(new LocalApiError(503, {
      code: "old_authority_failure",
      message: "old failure",
    }));
    await expect(oldRequest).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
      cause: { code: "old_authority_failure" },
    });

    expect(store.getState().failure?.code).toBe("prior_error");
  });

  it("resyncs and clears catalog when a same-sequence event comes from a new service", async () => {
    const bootstrap = vi.fn(async () => ({
      apiVersion: "v1" as const,
      serviceInstanceId: "service-new",
      state: "ready" as const,
      privateProtocolVersion: 36,
    }));
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-old",
      lastSequence: 5,
      providerCatalog: providerCatalog("old"),
      catalogStatus: "ready",
      selectedModelId: "old/old-model",
    });
    const commands = new WorkbenchCommands(client({
      bootstrap,
      snapshot: vi.fn(async () => ({
        ...snapshot,
        account: activeAccount("new-user"),
      })),
      listProviders: vi.fn(async () => providerCatalog("new")),
    }), store);

    expect(commands.acceptEvent({
      serviceInstanceId: "service-new",
      sequence: 5,
      revision: 2,
      kind: "catalog.updated",
      payload: {},
    })).toBe("resyncRequired");
    expect(store.getState().providerCatalog).toBeNull();

    await vi.waitFor(() => expect(store.getState()).toMatchObject({
      serviceInstanceId: "service-new",
      selectedModelId: "new/new-model",
    }));
    expect(bootstrap).toHaveBeenCalledOnce();
  });

  it("clears old catalog immediately when an account event changes active identity", async () => {
    const stale = deferred<Awaited<ReturnType<LocalApiClient["listProviders"]>>>();
    const listProviders = vi.fn()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce(providerCatalog("new"));
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount("old-user"),
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 5,
      providerCatalog: providerCatalog("old"),
      catalogStatus: "ready",
      selectedModelId: "old/old-model",
    });
    const commands = new WorkbenchCommands(client({ listProviders }), store);
    const staleRefresh = commands.refreshCatalog();
    await vi.waitFor(() => expect(listProviders).toHaveBeenCalledOnce());

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 6,
      revision: 2,
      kind: "account.updated",
      payload: activeAccount("new-user"),
    });

    expect(store.getState().providerCatalog).toBeNull();
    await vi.waitFor(() => expect(store.getState().selectedModelId).toBe("new/new-model"));
    stale.resolve(providerCatalog("stale"));
    await staleRefresh;
    expect(store.getState().selectedModelId).toBe("new/new-model");
  });

  it("keeps Credential values out of state and refetches after every mutation", async () => {
    const storeCredential = vi.fn(async (_providerId: string, value: string) => {
      expect(value).toBe("credential-sentinel");
      return { status: "verified" as const };
    });
    const listProviders = vi.fn(async () => ({
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [],
      searchServices: [],
    }));
    const listCredentials = vi.fn(async () => ({ data: [] }));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready" });
    const commands = new WorkbenchCommands(client({
      listProviders,
      listCredentials,
      storeCredential,
    }), store, () => "credential-request-1");

    await commands.storeCredential("deepseek", "credential-sentinel");

    expect(storeCredential).toHaveBeenCalledWith(
      "deepseek",
      "credential-sentinel",
      "credential-request-1",
    );
    expect(listProviders).toHaveBeenCalledOnce();
    expect(listCredentials).toHaveBeenCalledOnce();
    expect(store.getState().credentialMutationByProvider).toEqual({});
    expect(JSON.stringify(store.getState())).not.toContain("credential-sentinel");
  });

  it("uses a fresh idempotency ID when a user confirms a new Credential after failure", async () => {
    const storeCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "network",
      }))
      .mockResolvedValueOnce({ status: "verified" as const });
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready" });
    let sequence = 0;
    const commands = new WorkbenchCommands(client({ storeCredential }), store, (prefix) => (
      `${prefix}-${++sequence}`
    ));

    await expect(commands.storeCredential("deepseek", "first-secret"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.storeCredential("deepseek", "second-secret");

    expect(storeCredential.mock.calls.map(([, , requestId]) => requestId)).toEqual([
      "credential-store-1",
      "credential-store-2",
    ]);
    expect(JSON.stringify(store.getState())).not.toContain("first-secret");
    expect(JSON.stringify(store.getState())).not.toContain("second-secret");
  });

  it("does not reuse an uncertain delete ID after a successful store changes authority", async () => {
    const deleteCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ deleted: true });
    const storeCredential = vi.fn(async () => ({ status: "verified" as const }));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ deleteCredential, storeCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.deleteCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.storeCredential("deepseek", "replacement-secret");
    await commands.deleteCredential("deepseek");

    expect(deleteCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-delete-1",
      "credential-delete-3",
    ]);
  });

  it("does not reuse an uncertain revalidate ID after a successful store changes authority", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ status: "verified" as const });
    const storeCredential = vi.fn(async () => ({ status: "verified" as const }));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ revalidateCredential, storeCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.revalidateCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.storeCredential("deepseek", "replacement-secret");
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-3",
    ]);
  });

  it("invalidates retained Credential IDs on every authoritative account epoch", async () => {
    const deleteCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ deleted: true });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount("user-1"),
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ deleteCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.deleteCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: activeAccount("user-1"),
    });
    await commands.deleteCredential("deepseek");

    expect(deleteCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-delete-1",
      "credential-delete-2",
    ]);
  });

  it("invalidates retained Credential IDs when the Local Backend service instance changes", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ status: "verified" as const });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-old",
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ revalidateCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.revalidateCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    store.setState({ serviceInstanceId: "service-new" });
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-2",
    ]);
  });

  it("invalidates retained IDs when the same Provider status changes", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ status: "verified" as const });
    const listCredentials = vi.fn(async () => ({
      data: [{
        providerId: "deepseek",
        displayName: "DeepSeek",
        group: "modelProviders" as const,
        environmentVariable: "CATALYST_DEEPSEEK_API_KEY",
        status: "verified" as const,
      }],
    }));
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      credentials: [{
        providerId: "deepseek",
        displayName: "DeepSeek",
        group: "modelProviders",
        environmentVariable: "CATALYST_DEEPSEEK_API_KEY",
        status: "missing",
      }],
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ listCredentials, revalidateCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.revalidateCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    expect(store.getState().failure).toBeNull();
    await commands.refreshCatalog();
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-2",
    ]);
  });

  it("retains an uncertain Credential delete ID for an identical retry", async () => {
    const deleteCredential = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(0, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ deleted: true });
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ deleteCredential }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.deleteCredential("deepseek"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.deleteCredential("deepseek");

    expect(deleteCredential.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "credential-delete-1",
      "credential-delete-1",
    ]);
  });

  // 模型与 Thread 意图：证明 catalog 准入、更新后 read-back、切换恢复和请求 ID 绑定当前意图；模型命令接线变化触发。
  it("refreshes catalog.updated events and blocks unavailable model starts", async () => {
    const listProviders = vi.fn(async () => ({
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "missing" as const,
        models: [{ id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false }],
      }],
      searchServices: [],
    }));
    const startThread = vi.fn(async () => thread);
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready" });
    const commands = new WorkbenchCommands(client({ listProviders, startThread }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "catalog.updated",
      payload: { providerId: "deepseek" },
    });
    await vi.waitFor(() => expect(store.getState().catalogStatus).toBe("ready"));
    expect(store.getState().selectedModelId).toBeNull();
    await expect(commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      model: "deepseek/deepseek-v4-pro",
      modelProvider: "catalyst",
    })).rejects.toMatchObject({ code: "model_unavailable" });
    expect(startThread).not.toHaveBeenCalled();
  });

  it("does not let the generic Renderer start path select PPT Pro's reserved model", async () => {
    const started = { ...thread, id: "thread-ppt" };
    const startThread = vi.fn(async () => started);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "deepseek/deepseek-v4-pro",
              displayName: "DeepSeek V4 Pro",
              reserved: false,
            }],
          },
          {
            id: "openai",
            displayName: "OpenAI",
            selectable: true,
            credentialStatus: "managed",
            models: [{
              id: "openai/gpt-5.6-sol",
              displayName: "GPT-5.6",
              // The Local Backend reserves this model for PPT Pro. Saying false here let
              // the start path resolve it out of the ordinary ready-model list,
              // which withholds reserved models in the real app.
              reserved: true,
            }],
          },
        ],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
    });
    const commands = new WorkbenchCommands(client({ startThread }), store);

    await expect(commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "openai/gpt-5.6-sol",
      threadSource: "catalyst:ppt-pro",
      skills: [],
    })).rejects.toMatchObject({ code: "model_unavailable" });

    expect(startThread).not.toHaveBeenCalled();
    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("keeps the model selection when a started Thread comes back on a model the picker cannot resolve", async () => {
    // The start request is checked against the catalog before it leaves, but the Thread the Local Backend
    // returns is authoritative and need not carry the model that was asked for. When it named one
    // this catalog does not list, the global selection was nulled — and because every surface reads
    // that one value, the whole product (new task, quickstart, meeting minutes) fell back to the
    // no-model control, with the start guard then refusing every retry because the request no
    // longer matched the now-empty selection. A reserved-model rejection never covered this
    // authoritative-response case because it stops before the request reaches Local Backend.
    const started = {
      ...thread,
      id: "thread-migrated",
      model: "legacy/retired-model",
      modelProvider: "catalyst",
    };
    const startThread = vi.fn(async () => started);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: "deepseek/deepseek-v4-pro",
            displayName: "DeepSeek V4 Pro",
            reserved: false,
          }],
        }],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
    });
    const commands = new WorkbenchCommands(client({ startThread }), store);

    // The request itself is valid — it names the selected, resolvable model. Only the Thread that
    // comes back disagrees.
    await commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-pro",
      skills: [],
    });

    expect(store.getState()).toMatchObject({
      activeThreadId: "thread-migrated",
      selectedModelId: "deepseek/deepseek-v4-pro",
    });
  });

  it("persists an existing Thread reasoning effort through the authoritative route", async () => {
    const updated = { ...thread, reasoningEffort: "xhigh" as const };
    const updateThreadReasoningEffort = vi.fn(async () => updated);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
    });
    const commands = new WorkbenchCommands(
      client({ updateThreadReasoningEffort }),
      store,
      () => "effort-1",
    );

    await commands.updateThreadReasoningEffort(thread.id, "xhigh");

    expect(updateThreadReasoningEffort).toHaveBeenCalledWith(
      thread.id,
      "xhigh",
      "effort-1",
    );
    expect(store.getState().threads[thread.id]).toBe(updated);
  });

  it("updates an existing Thread model through the authoritative route before changing selection", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const updated = {
      ...thread,
      model: "deepseek/deepseek-v4-flash",
      modelProvider: "catalyst",
      reasoningEffort: "xhigh" as const,
    };
    const updateThreadModel = vi.fn(async () => updated);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
      autoCompactSettings: {
        enabled: true,
        scope: "total",
      },
      contextUsageByThread: {
        [thread.id]: {
          activeContextTokens: 136_900,
          autoCompactScopeTokens: 136_900,
          autoCompactScopeLimit: 224_132,
          fullContextWindowLimit: 249_036,
          tokensUntilCompaction: 87_232,
        },
      },
    });
    const commands = new WorkbenchCommands(client({ updateThreadModel }), store, () => "model-1");

    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-flash", "xhigh");
    expect(updateThreadModel).toHaveBeenCalledWith(
      thread.id,
      "deepseek/deepseek-v4-flash",
      "xhigh",
      "model-1",
    );
    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-flash");
    expect(store.getState().threads[thread.id]).toBe(updated);
    expect(store.getState().contextUsageByThread[thread.id]).toBeUndefined();

    updateThreadModel.mockRejectedValueOnce(new LocalApiError(502, {
      code: "runtime_request_failed",
      message: "failed",
    }));
    await expect(commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-pro", "high"))
      .rejects.toMatchObject({ code: "runtime_request_failed" });
    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-flash");
    expect(store.getState().failure).toBeNull();
  });

  it("uses the committed exact model returned by an existing-Thread update", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const committed = { ...thread, model: "deepseek/deepseek-v4-pro" };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
    });
    const commands = new WorkbenchCommands(
      client({ updateThreadModel: vi.fn(async () => committed) }),
      store,
      () => "model-1",
    );

    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-flash", "high");

    expect(store.getState().threads[thread.id]).toBe(committed);
    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("restores the authoritative per-Thread model when switching Threads", () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const first = { ...thread, id: "thread-pro", model: "deepseek/deepseek-v4-pro" } as ThreadResource;
    const second = {
      ...thread,
      id: "thread-flash",
      model: "deepseek/deepseek-v4-flash",
    } as ThreadResource;
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-flash",
      threads: { [first.id]: first, [second.id]: second },
      threadOrder: [first.id, second.id],
      activeThreadId: second.id,
    });
    const commands = new WorkbenchCommands(client(), store);

    commands.selectThread(first.id);

    expect(store.getState().selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("clears a conversation mutation banner when switching Threads", async () => {
    const first = { ...thread, id: "thread-first" } as ThreadResource;
    const second = { ...thread, id: "thread-second" } as ThreadResource;
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: first.id,
      threadOrder: [first.id, second.id],
      threads: { [first.id]: first, [second.id]: second },
    });
    const failure = new LocalApiError(500, {
      code: "turn_failed",
      message: "Turn failed.",
    });
    const commands = new WorkbenchCommands(client({
      interruptTurn: vi.fn(async () => { throw failure; }),
    }), store);

    await expect(commands.interruptTurn(first.id, "turn-1")).rejects.toBe(failure);
    expect(store.getState().failure?.code).toBe("turn_failed");

    commands.selectThread(second.id);

    expect(store.getState().failure).toBeNull();
  });

  it("keeps the ordinary model selection when a reserved-model Thread is opened", () => {
    // Clearing it here left the next ordinary conversation with no model, which
    // disables its composer with no control to recover the selection.
    const catalog = {
      defaultModel: "qwen/qwen3.7-plus",
      modelProviders: [
        {
          id: "qwen",
          displayName: "Qwen",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [{ id: "qwen/qwen3.7-plus", displayName: "Qwen3.7 Plus", reserved: false }],
        },
        {
          id: "openai",
          displayName: "OpenAI",
          selectable: true,
          credentialStatus: "managed" as const,
          models: [{ id: "openai/gpt-5.6-sol", displayName: "GPT-5.6 Sol", reserved: true }],
        },
      ],
      searchServices: [],
    };
    const ordinary = {
      ...thread,
      id: "thread-ordinary",
      model: "qwen/qwen3.7-plus",
    } as ThreadResource;
    const pptPro = {
      ...thread,
      id: "thread-ppt",
      model: "openai/gpt-5.6-sol",
      threadSource: "catalyst:ppt-pro",
    } as ThreadResource;
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "qwen/qwen3.7-plus",
      threads: { [ordinary.id]: ordinary, [pptPro.id]: pptPro },
      threadOrder: [ordinary.id, pptPro.id],
      activeThreadId: ordinary.id,
    });
    const commands = new WorkbenchCommands(client(), store);

    commands.selectThread(pptPro.id);

    expect(store.getState()).toMatchObject({
      activeThreadId: "thread-ppt",
      selectedModelId: "qwen/qwen3.7-plus",
    });
  });

  it("mints a new request ID when an uncertain model retry changes intent", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const updateThreadModel = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({
        ...thread,
        model: "deepseek/deepseek-v4-pro",
      });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ updateThreadModel }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-flash", "high"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-pro", "high");

    expect(updateThreadModel.mock.calls.map(([, , , requestId]) => requestId)).toEqual([
      "thread-model-1",
      "thread-model-2",
    ]);
  });

  it("reuses a retained request ID only for the identical model intent", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [{ id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false }],
      }],
      searchServices: [],
    };
    const updateThreadModel = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ ...thread, model: "deepseek/deepseek-v4-pro" });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ updateThreadModel }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-pro", "high"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-pro", "high");

    expect(updateThreadModel.mock.calls.map(([, , , requestId]) => requestId)).toEqual([
      "thread-model-1",
      "thread-model-1",
    ]);
  });

  it("never revives a historical Thread model request ID after A to B to A", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const updateThreadModel = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({ ...thread, model: "deepseek/deepseek-v4-pro" })
      .mockResolvedValueOnce({ ...thread, model: "deepseek/deepseek-v4-flash" });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
      activeThreadId: thread.id,
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ updateThreadModel }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-flash", "high"))
      .rejects.toMatchObject({ code: "network_unavailable" });
    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-pro", "high");
    await commands.updateThreadModel(thread.id, "deepseek/deepseek-v4-flash", "high");

    expect(updateThreadModel.mock.calls.map(([, , , requestId]) => requestId)).toEqual([
      "thread-model-1",
      "thread-model-2",
      "thread-model-3",
    ]);
  });

  it("binds a draft Thread start ID to its one current model intent", async () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    const startThread = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "network_unavailable",
        message: "response lost",
      }))
      .mockResolvedValueOnce({
        ...thread,
        id: "thread-flash",
        model: "deepseek/deepseek-v4-flash",
      });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-pro",
    });
    let sequence = 0;
    const commands = new WorkbenchCommands(
      client({ startThread }),
      store,
      (prefix) => `${prefix}-${++sequence}`,
    );

    await expect(commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-pro",
    })).rejects.toMatchObject({ code: "network_unavailable" });
    commands.selectModel("deepseek/deepseek-v4-flash");
    await commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-flash",
    });

    expect(startThread.mock.calls.map(([, requestId]) => requestId)).toEqual([
      "thread-1",
      "thread-2",
    ]);
  });

  it("classifies a newly created project Thread before the next workspace refresh", async () => {
    const created = {
      ...thread,
      id: "thread-project",
      model: "deepseek/deepseek-v4-pro",
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{ id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false }],
        }],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
      projects: {
        "project-1": {
          id: "project-1",
          name: "Alpha",
          root: "D:/work/alpha",
          createdAt: 1,
          updatedAt: 2,
        },
      },
      projectOrder: ["project-1"],
    });
    const commands = new WorkbenchCommands(client({
      startThread: vi.fn(async () => created),
    }), store);

    await commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "projectRoot", projectId: "project-1" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "xhigh",
    });

    expect(store.getState().threads[created.id]?.reasoningEffort).toBe("xhigh");
    expect(store.getState().placements[created.id]).toMatchObject({
      threadId: created.id,
      target: { type: "projectRoot", projectId: "project-1" },
    });
    expect(store.getState().activeProjectId).toBe("project-1");
  });

  it("keeps the requested xhigh effort when Thread start reports the model default", async () => {
    const created = {
      ...thread,
      id: "thread-xhigh",
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "high" as const,
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: "deepseek/deepseek-v4-pro",
            displayName: "DeepSeek V4 Pro",
            reserved: false,
          }],
        }],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
    });
    const commands = new WorkbenchCommands(client({
      startThread: vi.fn(async () => created),
    }), store);

    await commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "xhigh",
    });

    expect(store.getState().threads[created.id]?.reasoningEffort).toBe("xhigh");
  });

  it("registers a detached side Thread without replacing the active conversation", async () => {
    const created = {
      ...thread,
      id: "side-thread",
      model: "deepseek/deepseek-v4-pro",
    };
    const activeThread = { ...thread, id: "main-thread", model: "deepseek/deepseek-v4-pro" };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{ id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false }],
        }],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-pro",
      threads: { [activeThread.id]: activeThread },
      threadOrder: [activeThread.id],
      activeThreadId: activeThread.id,
      activeProjectId: "project-1",
    });
    const commands = new WorkbenchCommands(client({
      startThread: vi.fn(async () => created),
    }), store);

    await commands.startThread({
      ephemeral: true,
      initialPlacement: { type: "temporary" },
      modelProvider: "catalyst",
      model: "deepseek/deepseek-v4-pro",
    }, { activate: false });

    expect(store.getState().threads[created.id]).toBe(created);
    expect(store.getState().activeThreadId).toBe(activeThread.id);
    expect(store.getState().activeProjectId).toBe("project-1");
  });

  // 用量投影：证明可选用量读取、刷新保留与旧账号响应丢弃；usage hydration/refresh 变化触发，不证明计量持久化。
  it("hydrates authoritative account usage and replaces it after resync", async () => {
    const readAccountUsage = vi
      .fn()
      .mockResolvedValueOnce({
        rateLimits: { status: "available", primary: { usedPercent: 0 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 0 },
      })
      .mockResolvedValueOnce({
        rateLimits: { status: "available", primary: { usedPercent: 25 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 100 },
      });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ readAccountUsage }), store);

    await commands.hydrate();
    expect(store.getState().accountUsage?.tokenUsage).toMatchObject({ lifetimeTokens: 0 });
    await commands.resync(7);
    expect(store.getState().accountUsage?.tokenUsage).toMatchObject({ lifetimeTokens: 100 });
    expect(readAccountUsage).toHaveBeenCalledTimes(2);
  });

  it("refreshes account usage without clearing the current values while pending", async () => {
    let resolveUsage!: (value: Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>) => void;
    const readAccountUsage = vi.fn(() => new Promise<
      Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>
    >((resolve) => { resolveUsage = resolve; }));
    const currentUsage = {
      rateLimits: { status: "available" as const, primary: null, secondary: null },
      tokenUsage: { status: "available" as const, lifetimeTokens: 10 },
      points: {
        status: "available" as const,
        remainingPoints: 900,
        grantedPoints: 1_000,
        resetsAt: null,
      },
    };
    const refreshedUsage = {
      ...currentUsage,
      points: { ...currentUsage.points, remainingPoints: 800 },
    };
    const store = createWorkbenchStore();
    store.setState({ account: activeAccount("user-1"), accountUsage: currentUsage });
    const commands = new WorkbenchCommands(client({ readAccountUsage }), store);

    const refresh = commands.refreshAccountUsage();
    await vi.waitFor(() => expect(readAccountUsage).toHaveBeenCalledTimes(1));
    expect(store.getState().accountUsage).toBe(currentUsage);
    resolveUsage(refreshedUsage);
    await refresh;

    expect(store.getState().accountUsage).toEqual(refreshedUsage);
  });

  it("stores unavailable usage when an account usage refresh fails", async () => {
    const store = createWorkbenchStore();
    store.setState({ account: activeAccount("user-1") });
    const commands = new WorkbenchCommands(client({
      readAccountUsage: vi.fn(async () => { throw new Error("unavailable"); }),
    }), store);

    await commands.refreshAccountUsage();

    expect(store.getState().accountUsage).toEqual({
      rateLimits: { status: "unavailable" },
      tokenUsage: { status: "unavailable" },
      points: { status: "unavailable" },
    });
  });

  it("ignores a refreshed usage response from the previous account authority", async () => {
    let resolveUsage!: (value: Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>) => void;
    const readAccountUsage = vi.fn(() => new Promise<
      Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>
    >((resolve) => { resolveUsage = resolve; }));
    const store = createWorkbenchStore();
    store.setState({ account: activeAccount("user-old"), accountUsage: null });
    const commands = new WorkbenchCommands(client({ readAccountUsage }), store);

    const refresh = commands.refreshAccountUsage();
    await vi.waitFor(() => expect(readAccountUsage).toHaveBeenCalledTimes(1));
    store.setState({ account: activeAccount("user-new"), accountUsage: null });
    resolveUsage({
      rateLimits: { status: "unavailable" },
      tokenUsage: { status: "unavailable" },
      points: {
        status: "available",
        remainingPoints: 800,
        grantedPoints: 1_000,
        resetsAt: null,
      },
    });
    await refresh;

    expect(store.getState().accountUsage).toBeNull();
  });

  it("keeps active hydration ready when optional account usage is unavailable", async () => {
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({ readAccountUsage: vi.fn(async () => { throw new Error("unavailable"); }) }),
      store,
    );

    await commands.hydrate();

    expect(store.getState().rootState).toBe("ready");
    expect(store.getState().accountUsage).toEqual({
      rateLimits: { status: "unavailable" },
      tokenUsage: { status: "unavailable" },
      points: { status: "unavailable" },
    });
  });

  // Hydration 与账号切换：证明降级可用性、事件抢先和清空旧私有投影后提交新账号；跨域 hydrate/account 变化触发。
  it("hydrates only owner-scoped active and archived history in degraded authority mode", async () => {
    const archived = { ...thread, id: "thread-archived", preview: "archived" };
    const listCapabilities = vi.fn();
    const readSettings = vi.fn();
    const readAccountUsage = vi.fn();
    const listInteractions = vi.fn();
    const listThreads = vi.fn(async (query: { archived?: boolean }) => ({
      representation: "summary.v1" as const,
      data: query.archived ? [archived] : [thread],
      nextCursor: null,
    }));
    const degradedSnapshot: ProductSnapshot = {
      revision: 7,
      state: "degraded",
      account: {
        authenticated: true,
        access: "active",
        accountEpoch: 4,
        authoritySource: "lastKnownGood",
        accountId: "account-a",
        capabilities: [],
      },
      runtime: { connected: true, privateProtocolVersion: 36 },
    };
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        serviceInstanceId: "degraded-service",
        state: "degraded" as const,
        privateProtocolVersion: 36,
      })),
      snapshot: vi.fn(async () => degradedSnapshot),
      listThreads,
      listCapabilities,
      readSettings,
      readAccountUsage,
      listInteractions,
    }), store);

    await commands.hydrate();

    expect(store.getState()).toMatchObject({
      rootState: "degraded",
      threadOrder: ["thread-1"],
      archivedThreadOrder: ["thread-archived"],
      activeThreadId: null,
      account: { accountId: "account-a", authoritySource: "lastKnownGood" },
    });
    expect(listThreads).toHaveBeenCalledWith({ archived: false, limit: 100 });
    expect(listThreads).toHaveBeenCalledWith({ archived: true, limit: 100 });
    expect(listCapabilities).not.toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalled();
    expect(readAccountUsage).not.toHaveBeenCalled();
    expect(listInteractions).not.toHaveBeenCalled();
  });

  it("keeps the workspace usable and reports a safe error when the capability catalog is unavailable", async () => {
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({
        listCapabilities: vi.fn(async () => {
          throw new LocalApiError(502, {
            code: "capability_catalog_unavailable",
            message: "Capability catalog is unavailable.",
          });
        }),
      }),
      store,
    );

    await commands.hydrate();

    expect(store.getState()).toMatchObject({
      rootState: "ready",
      capabilities: [],
      threadOrder: ["thread-1"],
      projectOrder: ["project-1"],
      failure: { code: "capability_catalog_unavailable" },
    });
  });

  it("does not let background usage read overwrite a newer usage event or cursor", async () => {
    let resolveUsage!: (value: Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>) => void;
    const readAccountUsage = vi
      .fn()
      .mockImplementationOnce(() => new Promise<
        Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>
      >((resolve) => { resolveUsage = resolve; }))
      .mockResolvedValue({
        rateLimits: { status: "available", primary: { usedPercent: 25 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 200 },
        points: { status: "unavailable" },
      });
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1", lastSequence: 4 });
    const commands = new WorkbenchCommands(client({ readAccountUsage }), store);
    const hydration = commands.hydrate(4);
    await vi.waitFor(() => expect(readAccountUsage).toHaveBeenCalled());
    store.setState({
      account: {
        ...store.getState().account,
        accountEpoch: 0,
      },
    });

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 5,
      revision: 5,
      kind: "account.usageUpdated",
      payload: {
        accountEpoch: 0,
        usage: {
          rateLimits: { status: "available", primary: { usedPercent: 25 }, secondary: null },
          tokenUsage: { status: "available", lifetimeTokens: 200 },
          points: { status: "unavailable" },
        },
      },
    });
    resolveUsage({
      rateLimits: { status: "available", primary: { usedPercent: 10 }, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 100 },
      points: { status: "unavailable" },
    });
    await hydration;
    await vi.waitFor(() => expect(store.getState().rootState).toBe("ready"));

    expect(store.getState().accountUsage?.tokenUsage).toMatchObject({ lifetimeTokens: 200 });
    expect(store.getState().lastSequence).toBe(5);
    expect(readAccountUsage).toHaveBeenCalledTimes(1);
    expect(store.getState().threadOrder).toEqual(["thread-1"]);
    expect(store.getState().projectOrder).toEqual(["project-1"]);
  });

  it("does not let background usage read revive a signed-out account", async () => {
    let resolveUsage!: (value: Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>) => void;
    const readAccountUsage = vi.fn(() => new Promise<
      Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>
    >((resolve) => { resolveUsage = resolve; }));
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1" });
    const accountSnapshot = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue({
        revision: 3,
        state: "signedOut",
        account: { authenticated: false, access: "signedOut", capabilities: [] },
        runtime: { connected: true, privateProtocolVersion: 36 },
      });
    const commands = new WorkbenchCommands(
      client({ readAccountUsage, snapshot: accountSnapshot }),
      store,
    );
    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readAccountUsage).toHaveBeenCalled());

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    resolveUsage({
      rateLimits: { status: "available", primary: { usedPercent: 10 }, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 100 },
      points: { status: "unavailable" },
    });
    await hydration;
    expect(accountSnapshot).toHaveBeenCalledTimes(1);

    expect(store.getState().account.access).toBe("signedOut");
    expect(store.getState().accountUsage).toBeNull();
    expect(store.getState().rootState).toBe("signedOut");
    expect(store.getState().lastSequence).toBe(1);
  });

  it("keeps the ready workspace when a thread event supersedes background usage", async () => {
    let resolveUsage!: (value: Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>) => void;
    const readAccountUsage = vi
      .fn()
      .mockImplementationOnce(() => new Promise<
        Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>
      >((resolve) => { resolveUsage = resolve; }))
      .mockResolvedValue({
        rateLimits: { status: "available", primary: { usedPercent: 5 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 50 },
        points: { status: "unavailable" },
      });
    const listThreads = vi
      .fn()
      .mockResolvedValueOnce({ data: [thread], nextCursor: null })
      .mockResolvedValue({
        data: [{ ...thread, preview: "authoritative event thread" }],
        nextCursor: null,
      });
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1", lastSequence: 4 });
    const commands = new WorkbenchCommands(
      client({ readAccountUsage, listThreads }),
      store,
    );
    const hydration = commands.hydrate(4);
    await vi.waitFor(() => expect(readAccountUsage).toHaveBeenCalled());

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 5,
      revision: 5,
      kind: "thread.updated",
      payload: { ...thread, preview: "authoritative event thread" },
    });
    resolveUsage({
      rateLimits: { status: "available", primary: { usedPercent: 1 }, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 10 },
      points: { status: "unavailable" },
    });
    await hydration;
    await vi.waitFor(() => expect(store.getState().rootState).toBe("ready"));

    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(store.getState().threads["thread-1"].preview).toBe("authoritative event thread");
    expect(store.getState().lastSequence).toBe(5);
    expect(store.getState().projectOrder).toEqual(["project-1"]);
    expect(store.getState().autoCompactSettings).toMatchObject({ scope: "total" });
  });

  it("clears usage immediately when an account mutation switches active identity", async () => {
    const store = createWorkbenchStore();
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        user: { id: "user-old", email: "old@example.com", name: "Old", role: "user" },
        capabilities: [],
      },
      accountUsage: {
        rateLimits: { status: "available", primary: { usedPercent: 0 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 100 },
        points: { status: "unavailable" },
      },
    });
    const commands = new WorkbenchCommands(client({
      login: vi.fn(async () => ({
        authenticated: true,
        access: "active" as const,
        user: { id: "user-new", email: "new@example.com", name: "New", role: "user" },
        capabilities: [],
      })),
    }), store);

    await commands.login({ email: "new@example.com", password: "secret" });

    expect(store.getState().accountUsage).toBeNull();
  });

  it("keeps recovery commands outside the account epoch and commits login v2 authoritatively", async () => {
    const passwordResetStart = vi.fn(async (
      _request: { email: string },
      _requestId: string,
    ) => undefined);
    const loginV2 = vi.fn(async (
      _request: { email: string; password: string },
      _requestId: string,
    ) => activeAccount("user-new"));
    const store = createWorkbenchStore();
    const before = activeAccount("user-old");
    store.setState({ account: before, rootState: "ready" });
    const commands = new WorkbenchCommands(client({
      passwordResetStart,
      loginV2,
    }), store, (prefix) => `${prefix}-request`);

    await commands.passwordResetStart({ email: "user@example.com" });
    expect(store.getState().account).toBe(before);

    await commands.loginV2({
      email: "user@example.com",
      password: "replacement-secret",
    });

    expect(passwordResetStart.mock.calls[0]?.[1]).toBe("password-reset-start-request");
    expect(loginV2.mock.calls[0]?.[1]).toBe("login-v2-request");
    expect(store.getState().account.user?.id).toBe("user-new");
  });

  it("invalidates cross-domain authority when an account mutation switches identity", async () => {
    const existingAutomation = automationDefinition();
    const listAutomationPage = vi.fn(async () => ({
      representation: "page.v1" as const,
      data: [],
      nextCursor: null,
    }));
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: activeAccount("user-old"),
      rootState: "ready",
      integration: { ...s.integration, catalog: { skills: [], plugins: [] } },
      automation: { ...s.automation, definitions: { [existingAutomation.id]: existingAutomation }, order: [existingAutomation.id] },
    }));
    const commands = new WorkbenchCommands(client({
      listAutomationPage,
      login: vi.fn(async () => activeAccount("user-new")),
    }), store);

    await commands.login({ email: "new@example.com", password: "secret" });

    expect(store.getState().integration.catalog).toBeNull();
    expect(store.getState().automation.definitions).toEqual({});
    expect(listAutomationPage).toHaveBeenCalledOnce();
  });

  it("commits a new account only with old private projections already cleared", async () => {
    const store = createWorkbenchStore();
    const oldThread = { ...thread, id: "old-thread" };
    store.setState({
      account: activeAccount("user-old"),
      rootState: "ready",
      threads: { [oldThread.id]: oldThread },
      threadOrder: [oldThread.id],
      projects: {
        "project-1": {
          id: "project-1",
          name: "Old Project",
          root: "D:/work/old",
          createdAt: 1,
          updatedAt: 1,
        },
      },
      projectOrder: ["project-1"],
      settings: settingsResource(1, "catalyst"),
      runtimeDiagnostics: diagnostics(),
      legacyHistoryNotice: true,
    });
    const observedNewAccountStates: ReturnType<typeof store.getState>[] = [];
    const unsubscribe = store.subscribe((state) => {
      if (state.account.user?.id === "user-new") {
        observedNewAccountStates.push(state);
      }
    });
    const commands = new WorkbenchCommands(client({
      login: vi.fn(async () => activeAccount("user-new")),
    }), store);

    await commands.login({ email: "new@example.com", password: "secret" });
    unsubscribe();

    expect(observedNewAccountStates.length).toBeGreaterThan(0);
    for (const state of observedNewAccountStates) {
      expect(state).toMatchObject({
        rootState: "ready",
        threads: {},
        threadOrder: [],
        projects: {},
        projectOrder: [],
        settings: null,
        runtimeDiagnostics: null,
        legacyHistoryNotice: false,
      });
    }
  });

  // 事件游标：证明同 service 单调推进、重启才重置及重连排队；resync/cursor 接线变化触发，不证明 socket 传输。
  it("never rolls the event cursor backward on same-service resync", async () => {
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1", lastSequence: 12 });
    const commands = new WorkbenchCommands(client(), store);

    await commands.resync(7);

    expect(store.getState().lastSequence).toBe(12);
  });

  it("resets the event cursor only after an authoritative service restart", async () => {
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-old", lastSequence: 12 });
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        serviceInstanceId: "service-new",
        state: "ready" as const,
        privateProtocolVersion: 36,
      })),
    }), store);

    await commands.resync(2);

    expect(store.getState().serviceInstanceId).toBe("service-new");
    expect(store.getState().lastSequence).toBe(2);
  });

  it("queues a restart latest cursor behind an in-flight reconnect hydrate", async () => {
    let resolveBootstrap!: (value: Awaited<ReturnType<LocalApiClient["bootstrap"]>>) => void;
    const bootstrap = vi
      .fn()
      .mockImplementationOnce(() => new Promise<
        Awaited<ReturnType<LocalApiClient["bootstrap"]>>
      >((resolve) => { resolveBootstrap = resolve; }))
      .mockResolvedValue({
        apiVersion: "v1",
        serviceInstanceId: "service-new",
        state: "ready",
        privateProtocolVersion: 36,
      });
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-old", lastSequence: 12 });
    const commands = new WorkbenchCommands(client({ bootstrap }), store);

    const reconnect = commands.resync();
    const latest = commands.resync(2);
    resolveBootstrap({
      apiVersion: "v1",
      serviceInstanceId: "service-new",
      state: "ready",
      privateProtocolVersion: 36,
    });
    await Promise.all([reconnect, latest]);

    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(store.getState().serviceInstanceId).toBe("service-new");
    expect(store.getState().lastSequence).toBe(2);
  });

  // 归档读取失效：证明永久删除、后发读取和登出让旧响应失效；archived hydration gate 变化触发。
  it("discards an archived hydration invalidated by permanent deletion", async () => {
    const archived = { ...thread, id: "archived", name: "Archived" };
    const metadata = deferred<{ data: Array<{ threadId: string; pinned: boolean }> }>();
    const listThreadMetadata = vi.fn(() => metadata.promise);
    const store = createWorkbenchStore();
    store.setState({
      archivedThreads: { archived },
      archivedThreadOrder: ["archived"],
    });
    const commands = new WorkbenchCommands(client({
      deleteThread: vi.fn(async () => undefined),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [archived], nextCursor: null,
      })),
      listThreadMetadata,
    }), store, () => "request-1");

    const hydration = commands.hydrateArchivedThreads();
    await vi.waitFor(() => expect(listThreadMetadata).toHaveBeenCalledOnce());
    await commands.deleteThread("archived");
    metadata.resolve({ data: [{ threadId: "archived", pinned: false }] });
    await hydration;

    expect(store.getState().archivedThreads.archived).toBeUndefined();
    expect(store.getState().archivedThreadOrder).toEqual([]);
  });

  it("keeps the newest archived hydration when responses finish out of order", async () => {
    const older = { ...thread, id: "older", name: "Older" };
    const newer = { ...thread, id: "newer", name: "Newer" };
    const olderMetadata = deferred<{ data: Array<{ threadId: string; pinned: boolean }> }>();
    const listThreads = vi.fn()
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [older],
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        representation: "summary.v1" as const,
        data: [newer],
        nextCursor: null,
      });
    const listThreadMetadata = vi.fn()
      .mockImplementationOnce(() => olderMetadata.promise)
      .mockResolvedValueOnce({ data: [{ threadId: "newer", pinned: true }] });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({ listThreads, listThreadMetadata }),
      store,
    );

    const first = commands.hydrateArchivedThreads();
    await vi.waitFor(() => expect(listThreadMetadata).toHaveBeenCalledTimes(1));
    await commands.hydrateArchivedThreads();
    olderMetadata.resolve({ data: [{ threadId: "older", pinned: false }] });
    await first;

    expect(store.getState().archivedThreadOrder).toEqual(["newer"]);
    expect(store.getState().archivedThreads.newer).toEqual({
      ...newer,
      turns: [],
    });
    expect(store.getState().archivedThreads.older).toBeUndefined();
  });

  it("discards archived hydration after a remote sign-out event", async () => {
    const archived = { ...thread, id: "archived", name: "Archived" };
    const metadata = deferred<{ data: Array<{ threadId: string; pinned: boolean }> }>();
    const listThreadMetadata = vi.fn(() => metadata.promise);
    const store = createWorkbenchStore();
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        accountEpoch: 0,
        authoritySource: "live",
        capabilities: [],
      },
      rootState: "ready",
    });
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [archived], nextCursor: null,
      })),
      listThreadMetadata,
    }), store);

    const hydration = commands.hydrateArchivedThreads();
    await vi.waitFor(() => expect(listThreadMetadata).toHaveBeenCalledOnce());
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    metadata.resolve({ data: [{ threadId: "archived", pinned: false }] });
    await hydration;

    expect(store.getState().rootState).toBe("signedOut");
    expect(store.getState().archivedThreadOrder).toEqual([]);
    expect(store.getState().archivedThreads.archived).toBeUndefined();
  });


  // Rerun 协同：证明 fork/reset/placement 与启动顺序、保留失败产物及逐 source 互斥；history facade 协同变化触发。
  it("reruns a final message unchanged from the penultimate Turn", async () => {
    const source = historicalThread();
    const fork = { ...source, id: "fork-id", turns: source.turns.slice(0, 2) };
    const forkThread = vi.fn(async () => fork);
    const startTurn = vi.fn(async (threadId: string) => turnStart(threadId));
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });

    await new WorkbenchCommands(
      client({ forkThread, startTurn }),
      store,
      () => "request-1",
    ).rerunFromMessage("source", "user-3");

    expect(forkThread).toHaveBeenCalledWith(
      "source",
      { lastTurnId: "turn-2" },
      "request-1",
    );
    expect(startTurn).toHaveBeenCalledWith(
      "fork-id",
      expect.objectContaining({ prompt: "prompt 3" }),
      "request-1",
    );
  });

  it("resets a first-Turn fork using the authoritative effective Turn count", async () => {
    const source = historicalThread();
    const fullFork = { ...source, id: "fork-id" };
    const authoritativeFork = {
      ...fullFork,
      turns: [
        ...fullFork.turns,
        { id: "turn-4", state: "failed" as const, items: [] },
      ],
    };
    const resetFork = { ...fullFork, turns: [] };
    const calls: unknown[][] = [];
    const api = client({
      forkThread: vi.fn(async (threadId, request) => {
        calls.push(["forkThread", threadId, request]);
        return fullFork;
      }),
      readThread: vi.fn(async (threadId) => {
        calls.push(["readThread", threadId]);
        return authoritativeFork;
      }),
      rollbackThread: vi.fn(async (threadId, request) => {
        calls.push(["rollbackThread", threadId, request]);
        return resetFork;
      }),
      startTurn: vi.fn(async (threadId, request) => {
        calls.push(["startTurn", threadId, request]);
        return turnStart(threadId);
      }),
    });
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });

    const result = await new WorkbenchCommands(api, store, () => "request-1")
      .rerunFromMessage("source", "user-1", "edited first");

    expect(calls).toEqual([
      ["forkThread", "source", {}],
      ["readThread", "fork-id"],
      ["rollbackThread", "fork-id", { numTurns: 4 }],
      ["startTurn", "fork-id", expect.objectContaining({ prompt: "edited first" })],
    ]);
    expect(result.thread).toBe(resetFork);
    expect(store.getState().threads["fork-id"]).toBe(resetFork);
    expect(store.getState().threads.source).toBe(source);
  });

  it("retains a first-Turn fork when its authoritative history is not resettable", async () => {
    const source = historicalThread();
    const fullFork = { ...source, id: "fork-id" };
    const authoritativeFork = {
      ...fullFork,
      turns: [
        ...fullFork.turns,
        { id: "active", state: "inProgress" as const, items: [] },
      ],
    };
    const rollbackThread = vi.fn();
    const startTurn = vi.fn();
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });
    const commands = new WorkbenchCommands(
      client({
        forkThread: vi.fn(async () => fullFork),
        readThread: vi.fn(async () => authoritativeFork),
        rollbackThread,
        startTurn,
      }),
      store,
      () => "request-1",
    );

    await expect(commands.rerunFromMessage("source", "user-1"))
      .rejects.toMatchObject({ code: "history_fork_not_resettable" });

    expect(rollbackThread).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
    expect(store.getState().activeThreadId).toBe("fork-id");
    expect(store.getState().threads["fork-id"]).toBe(authoritativeFork);
    expect(store.getState().threads.source).toBe(source);
    expect(store.getState().historyRerunBySource.source).toMatchObject({
      forkThreadId: "fork-id",
      phase: "reading",
      failure: { code: "history_fork_not_resettable" },
    });
  });

  it.each([
    ["reading", "read_failed"],
    ["resetting", "rollback_failed"],
    ["starting", "turn_start_failed"],
  ] as const)(
    "retains the authoritative fork after a %s failure",
    async (failedPhase, errorCode) => {
      const source = historicalThread();
      const fork = { ...source, id: "fork-id" };
      const resetFork = { ...fork, turns: [] };
      const failure = new LocalApiError(503, { code: errorCode, message: "failed" });
      const api = client({
        forkThread: vi.fn(async () => fork),
        readThread: vi.fn(async () => {
          if (failedPhase === "reading") throw failure;
          return fork;
        }),
        rollbackThread: vi.fn(async () => {
          if (failedPhase === "resetting") throw failure;
          return resetFork;
        }),
        startTurn: vi.fn(async (threadId: string) => {
          if (failedPhase === "starting") throw failure;
          return turnStart(threadId);
        }),
      });
      const store = createWorkbenchStore();
      store.setState({ threads: { source }, threadOrder: ["source"] });

      await expect(
        new WorkbenchCommands(api, store, () => "request-1")
          .rerunFromMessage("source", "user-1"),
      ).rejects.toMatchObject({ code: errorCode });

      expect(store.getState().activeThreadId).toBe("fork-id");
      expect(store.getState().threads.source).toBe(source);
      expect(store.getState().threads["fork-id"]).toBe(
        failedPhase === "starting" ? resetFork : fork,
      );
      expect(store.getState().historyRerunBySource.source).toEqual({
        forkThreadId: "fork-id",
        phase: failedPhase,
        failure: expect.objectContaining({ code: errorCode }),
      });
    },
  );

  it("allows the source workflow to retry after a retained-fork failure", async () => {
    const source = historicalThread();
    const firstFork = { ...source, id: "fork-failed", turns: [source.turns[0]] };
    const retryFork = { ...source, id: "fork-retry", turns: [source.turns[0]] };
    const startTurn = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "turn_start_failed",
        message: "failed",
      }))
      .mockResolvedValueOnce(turnStart("fork-retry"));
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });
    const commands = new WorkbenchCommands(
      client({
        forkThread: vi.fn()
          .mockResolvedValueOnce(firstFork)
          .mockResolvedValueOnce(retryFork),
        startTurn,
      }),
      store,
      (prefix) => `${prefix}-request`,
    );

    await expect(commands.rerunFromMessage("source", "user-2"))
      .rejects.toMatchObject({ code: "turn_start_failed" });
    expect(store.getState().historyRerunBySource.source.failure?.code)
      .toBe("turn_start_failed");

    await expect(commands.rerunFromMessage("source", "user-2"))
      .resolves.toMatchObject({ thread: { id: "fork-retry" } });
    expect(store.getState().historyRerunBySource).toEqual({});
    expect(store.getState().threads.source).toBe(source);
  });

  it("publishes fork protection before activating the fork", async () => {
    const source = historicalThread();
    const fork = { ...source, id: "fork-id", turns: [source.turns[0]] };
    const accepted = deferred<ReturnType<typeof turnStart>>();
    let startAccepted = false;
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"], activeThreadId: "source" });
    const unsafeSnapshots: string[] = [];
    const unsubscribe = store.subscribe((state) => {
      if (
        !startAccepted
        && state.activeThreadId === "fork-id"
        && state.historyRerunBySource.source?.forkThreadId !== "fork-id"
      ) {
        unsafeSnapshots.push("active fork was not protected");
      }
    });
    const commands = new WorkbenchCommands(
      client({
        forkThread: vi.fn(async () => fork),
        startTurn: vi.fn(async () => {
          const result = await accepted.promise;
          startAccepted = true;
          return result;
        }),
      }),
      store,
      () => "request-1",
    );

    const operation = commands.rerunFromMessage("source", "user-2");
    await vi.waitFor(() => expect(store.getState().activeThreadId).toBe("fork-id"));
    expect(unsafeSnapshots).toEqual([]);
    accepted.resolve(turnStart("fork-id"));
    await operation;
    unsubscribe();
  });

  it("retains and identifies a fork when placement inheritance fails", async () => {
    const source = historicalThread();
    const fork = { ...source, id: "fork-id", turns: [source.turns[0]] };
    const target = { type: "projectRoot" as const, projectId: "project-1" };
    const store = createWorkbenchStore();
    store.setState({
      threads: { source },
      threadOrder: ["source"],
      placements: {
        source: { threadId: "source", target, revision: 1, updatedAt: 1 },
      },
    });
    const commands = new WorkbenchCommands(
      client({
        forkThread: vi.fn(async () => fork),
        movePlacement: vi.fn(async () => {
          throw new LocalApiError(503, {
            code: "placement_copy_failed",
            message: "failed",
          });
        }),
      }),
      store,
      () => "request-1",
    );

    await expect(commands.rerunFromMessage("source", "user-2"))
      .rejects.toMatchObject({ code: "placement_copy_failed" });
    expect(store.getState().activeThreadId).toBe("fork-id");
    expect(store.getState().threads.source).toBe(source);
    expect(store.getState().historyRerunBySource.source).toMatchObject({
      forkThreadId: "fork-id",
      phase: "forking",
      failure: { code: "placement_copy_failed" },
    });
  });

  it("rejects duplicate reruns per source while allowing unrelated sources", async () => {
    const source = historicalThread();
    const other = { ...historicalThread(), id: "other" };
    const sourceFork = deferred<ThreadResource>();
    const otherFork = deferred<ThreadResource>();
    const forkThread = vi.fn((threadId: string) => (
      threadId === "source" ? sourceFork.promise : otherFork.promise
    ));
    const startTurn = vi.fn(async (threadId: string) => turnStart(threadId));
    const store = createWorkbenchStore();
    store.setState({
      threads: { source, other },
      threadOrder: ["source", "other"],
    });
    const commands = new WorkbenchCommands(
      client({ forkThread, startTurn }),
      store,
      () => "request-1",
    );

    const sourceOperation = commands.rerunFromMessage("source", "user-2");
    await expect(commands.rerunFromMessage("source", "user-2"))
      .rejects.toMatchObject({ code: "history_rerun_in_progress" });
    expect(store.getState().failure).toBeNull();
    expect(store.getState().historyRerunBySource.source.noticeFailure?.code)
      .toBe("history_rerun_in_progress");
    const otherOperation = commands.rerunFromMessage("other", "user-2");
    expect(forkThread).toHaveBeenCalledTimes(2);

    sourceFork.resolve({ ...source, id: "source-fork", turns: [source.turns[0]] });
    otherFork.resolve({ ...other, id: "other-fork", turns: [other.turns[0]] });
    await Promise.all([sourceOperation, otherOperation]);

    expect(store.getState().historyRerunBySource).toEqual({});
    await commands.rerunFromMessage("source", "user-2");
    expect(forkThread).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["missing-source", "user-1", undefined, "history_message_not_found"],
    ["source", "missing-item", undefined, "history_message_not_found"],
    ["source", "user-2", "   ", "history_message_invalid"],
  ] as const)(
    "stores a safe preflight error for %s / %s",
    async (threadId, itemId, prompt, errorCode) => {
      const source = historicalThread();
      const store = createWorkbenchStore();
      store.setState({ threads: { source }, threadOrder: ["source"] });
      const commands = new WorkbenchCommands(client(), store, () => "request-1");

      await expect(commands.rerunFromMessage(threadId, itemId, prompt))
        .rejects.toMatchObject({ code: errorCode });
      expect(store.getState().failure).toBeNull();
      expect(store.getState().historyRerunBySource[threadId].failure?.code)
        .toBe(errorCode);
      expect(store.getState().threads.source).toBe(source);
    },
  );

  it.each([
    [1, "history_turn_in_progress"],
    [0, "history_turn_in_progress"],
  ] as const)(
    "stores a safe error when target or predecessor Turn %s is in progress",
    async (turnIndex, errorCode) => {
      const source = historicalThread();
      source.turns[turnIndex].state = "inProgress";
      const store = createWorkbenchStore();
      store.setState({ threads: { source }, threadOrder: ["source"] });

      await expect(
        new WorkbenchCommands(client(), store, () => "request-1")
          .rerunFromMessage("source", "user-2"),
      ).rejects.toMatchObject({ code: errorCode });
      expect(store.getState().failure).toBeNull();
      expect(store.getState().historyRerunBySource.source.failure?.code)
        .toBe(errorCode);
    },
  );

  // History 投影：证明列表摘要不覆盖已加载 turns/选择、可选 metadata 失败保留有效状态；列表与 hydrate 合并变化触发。
  it("hydrates active metadata and archived threads separately while rejecting a stale active ID", async () => {
    const archived = {
      ...thread,
      id: "archived",
      name: "Archived",
      turns: [{ id: "listed-archived", state: "completed" as const, items: [] }],
    };
    const listThreads = vi.fn(async (query = {}) => ({
      representation: "summary.v1" as const,
      data: query.archived ? [archived] : [thread],
      nextCursor: null,
    }));
    const listThreadMetadata = vi.fn(async (ids: string[]) => ({
      data: ids.map((threadId) => ({ threadId, pinned: threadId === "archived" })),
    }));
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      activeThreadId: "stale",
      historyRerunBySource: {
        stale: {
          phase: "starting",
          forkThreadId: "fork",
          failure: structuredFailure("failed"),
        },
      },
    });
    const commands = new WorkbenchCommands(
      client({ listThreads, listThreadMetadata }),
      store,
      () => "request-1",
    );

    await commands.hydrate();
    expect(listThreads).toHaveBeenNthCalledWith(1, { archived: false, limit: 100 });
    expect(store.getState().activeThreadId).toBeNull();
    expect(store.getState().historyRerunBySource).toEqual({});
    expect(store.getState().threadMetadata["thread-1"]).toEqual({
      threadId: "thread-1",
      pinned: false,
    });
    expect(store.getState().threads.archived).toBeUndefined();

    await commands.hydrateArchivedThreads();
    expect(listThreads).toHaveBeenLastCalledWith({ archived: true, limit: 100 });
    expect(store.getState().threads.archived).toBeUndefined();
    expect(store.getState().archivedThreads.archived).toEqual({
      ...archived,
      turns: [],
    });
    expect(store.getState().archivedThreadOrder).toEqual(["archived"]);
    expect(store.getState().threadMetadata.archived.pinned).toBe(true);
  });

  it("does not select a listed thread or read thread integrations without an active selection", async () => {
    const readThreadSkillDefaults = vi.fn<LocalApiClient["readThreadSkillDefaults"]>();
    const readThreadPluginGrants = vi.fn<LocalApiClient["readThreadPluginGrants"]>();
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      readThreadSkillDefaults,
      readThreadPluginGrants,
    }), store);

    await commands.hydrate();

    expect(store.getState().threadOrder).toEqual(["thread-1"]);
    expect(store.getState().activeThreadId).toBeNull();
    expect(readThreadSkillDefaults).not.toHaveBeenCalled();
    expect(readThreadPluginGrants).not.toHaveBeenCalled();
  });

  it("projects a cold summary with empty turns and reads authority when opened", async () => {
    const listed = {
      id: thread.id,
      name: thread.name,
      preview: thread.preview,
      ephemeral: thread.ephemeral,
      modelProvider: thread.modelProvider,
      cwd: thread.cwd,
      model: "deepseek/deepseek-v4-pro",
    };
    const loaded = {
      ...listed,
      turns: [{ id: "loaded", state: "completed" as const, items: [] }],
    };
    const readThreadHistory = vi.fn(async () => ({
      representation: "history.v1" as const,
      thread: loaded,
      nextCursor: null,
      activeTurnId: null,
    }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [listed], nextCursor: null,
      })),
      readThreadHistory,
    }), store);

    await commands.hydrate();
    expect(store.getState().threads[listed.id].turns).toEqual([]);

    commands.selectThread(listed.id);
    await commands.openThread(listed.id);

    expect(readThreadHistory).toHaveBeenCalledWith(listed.id);
    expect(store.getState().threads[listed.id].turns).toEqual(loaded.turns);
  });

  it("preserves loaded optional thread metadata when a same-authority summary omits it", async () => {
    const loaded = {
      ...thread,
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "high" as const,
    };
    const listed = {
      id: loaded.id,
      name: loaded.name,
      preview: "summary refresh",
      ephemeral: loaded.ephemeral,
      modelProvider: loaded.modelProvider,
      cwd: loaded.cwd,
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      threads: { [loaded.id]: loaded },
      threadOrder: [loaded.id],
    });
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const,
        data: [listed],
        nextCursor: null,
      })),
    }), store);

    await commands.hydrate();

    expect(store.getState().threads[loaded.id]).toMatchObject({
      preview: "summary refresh",
      model: loaded.model,
      reasoningEffort: loaded.reasoningEffort,
    });
  });

  it("keeps same-authority thread metadata when its best-effort refresh fails", async () => {
    const store = createWorkbenchStore();
    const priorMetadata = { threadId: thread.id, pinned: true };
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      threadMetadata: { [thread.id]: priorMetadata },
    });
    const commands = new WorkbenchCommands(client({
      listThreadMetadata: vi.fn(async () => {
        throw new Error("metadata unavailable");
      }),
    }), store);

    await expect(commands.hydrate()).resolves.toBeUndefined();

    expect(store.getState().threadMetadata[thread.id]).toBe(priorMetadata);
    expect(store.getState().rootState).toBe("ready");
  });

  it("does not replace loaded archived turns with an archived list projection", async () => {
    const loaded = {
      ...thread,
      id: "archived",
      turns: [{ id: "turn-loaded", state: "completed" as const, items: [] }],
    };
    const listed = { ...loaded, preview: "updated summary", turns: [] };
    const store = createWorkbenchStore();
    store.setState({ archivedThreads: { [loaded.id]: loaded } });
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [listed], nextCursor: null,
      })),
    }), store);

    await commands.hydrateArchivedThreads();

    expect(store.getState().archivedThreads[loaded.id]).toMatchObject({
      preview: "updated summary",
      turns: loaded.turns,
    });
  });

  it("preserves an explicitly active loaded thread during same-authority resync", async () => {
    const loaded = {
      ...thread,
      turns: [{ id: "turn-loaded", state: "completed" as const, items: [] }],
    };
    const listed = { ...thread, preview: "updated summary", turns: [] };
    const archived = {
      ...thread,
      id: "archived",
      turns: [{ id: "archived-loaded", state: "completed" as const, items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      threads: { [loaded.id]: loaded },
      threadOrder: [loaded.id],
      activeThreadId: loaded.id,
      archivedThreads: { [archived.id]: archived },
      archivedThreadOrder: [archived.id],
    });
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [listed], nextCursor: null,
      })),
    }), store);

    await commands.hydrate();

    expect(store.getState().activeThreadId).toBe(loaded.id);
    expect(store.getState().threads[loaded.id]).toMatchObject({
      preview: "updated summary",
      turns: loaded.turns,
    });
    expect(store.getState().archivedThreads[archived.id]).toBe(archived);
    expect(store.getState().archivedThreadOrder).toEqual([archived.id]);
  });

  it("removes active threads from a retained archived projection during resync", async () => {
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      archivedThreads: { [thread.id]: thread },
      archivedThreadOrder: [thread.id],
    });
    const commands = new WorkbenchCommands(client(), store);

    await commands.hydrate();

    expect(store.getState().threads[thread.id]).toBeDefined();
    expect(store.getState().archivedThreads[thread.id]).toBeUndefined();
    expect(store.getState().archivedThreadOrder).toEqual([]);
  });

  it("does not overwrite a newer explicit selection while hydrate optional reads settle", async () => {
    const optionalRead = deferred<Awaited<ReturnType<LocalApiClient["readThreadSkillDefaults"]>>>();
    const readThreadSkillDefaults = vi.fn(() => optionalRead.promise);
    const first = {
      ...thread,
      turns: [{ id: "turn-first", state: "completed" as const, items: [] }],
    };
    const second = {
      ...thread,
      id: "thread-2",
      turns: [{ id: "turn-second", state: "completed" as const, items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      threads: { [first.id]: first },
      threadOrder: [first.id],
      activeThreadId: first.id,
    });
    const commands = new WorkbenchCommands(client({
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const,
        data: [{ ...first, turns: [] }],
        nextCursor: null,
      })),
      listThreadMetadata: vi.fn(async () => ({ data: [] })),
      readThreadSkillDefaults,
    }), store);

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readThreadSkillDefaults).toHaveBeenCalledWith(first.id));
    store.setState((state) => ({
      activeThreadId: second.id,
      threads: { ...state.threads, [second.id]: second },
    }));
    optionalRead.resolve({ threadId: first.id, revision: 0, skills: [] });
    await hydration;

    expect(store.getState().activeThreadId).toBe(second.id);
    expect(store.getState().threads[second.id].turns).toEqual(second.turns);
    expect(store.getState().threadOrder).toEqual([second.id, first.id]);
  });

  it.each([
    {
      name: "service replacement",
      accountBefore: active,
      accountAfter: active,
      serviceBefore: "service-old",
      serviceAfter: "service-new",
    },
    {
      name: "account switch",
      accountBefore: {
        ...active,
        accountEpoch: 1,
        authoritySource: "live" as const,
        accountId: "account-a",
      },
      accountAfter: {
        ...active,
        accountEpoch: 2,
        authoritySource: "live" as const,
        accountId: "account-b",
      },
      serviceBefore: "service-1",
      serviceAfter: "service-1",
    },
    {
      name: "foreign-service recovery",
      accountBefore: {
        ...active,
        accountEpoch: 3,
        authoritySource: "lastKnownGood" as const,
        accountId: "account-a",
      },
      accountAfter: {
        ...active,
        accountEpoch: 3,
        authoritySource: "live" as const,
        accountId: "account-a",
      },
      serviceBefore: "foreign-service",
      serviceAfter: "owned-service",
    },
  ])("clears active selection during $name", async ({
    accountBefore,
    accountAfter,
    serviceBefore,
    serviceAfter,
  }) => {
    const loaded = {
      ...thread,
      turns: [{ id: "foreign-turn", state: "completed" as const, items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: accountBefore,
      serviceInstanceId: serviceBefore,
      threads: { [loaded.id]: loaded },
      threadOrder: [loaded.id],
      activeThreadId: loaded.id,
      threadMetadata: { [loaded.id]: { threadId: loaded.id, pinned: true } },
      archivedThreads: { archived: { ...loaded, id: "archived" } },
      archivedThreadOrder: ["archived"],
    });
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        serviceInstanceId: serviceAfter,
        state: "ready" as const,
        privateProtocolVersion: 36,
      })),
      snapshot: vi.fn(async () => ({ ...snapshot, account: accountAfter })),
      listThreadMetadata: vi.fn(async () => {
        throw new Error("metadata unavailable");
      }),
      readPlacement: vi.fn(async () => {
        throw new Error("placement unavailable");
      }),
    }), store);

    await commands.hydrate();

    expect(store.getState().activeThreadId).toBeNull();
    expect(store.getState().threads[thread.id].turns).toEqual([]);
    expect(store.getState().threadMetadata[loaded.id]).toBeUndefined();
    expect(store.getState().archivedThreads).toEqual({});
    expect(store.getState().archivedThreadOrder).toEqual([]);
    expect(store.getState().placements).toEqual({});
    expect(store.getState().activeProjectId).toBe("project-1");
    expect(store.getState().placementFailure?.code).toBe("placement_request_failed");
    expect(store.getState().failure).toBeNull();
  });

  it("publishes a scoped failure when archived hydration fails", async () => {
    const listThreads = vi.fn(async () => {
      throw new Error("archived list boom");
    });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ listThreads }), store);

    await commands.hydrateArchivedThreads();

    expect(store.getState().archivedThreadsFailure?.code).toBe(
      "archived_threads_unavailable",
    );
    expect(store.getState().failure).toBeNull();
    expect(store.getState().archivedThreadOrder).toEqual([]);
  });

  // Thread mutation 提交：证明 archive/rename/fork/rollback/restore 的成功 read-back 与部分失败归属；跨 owner 提交变化触发。
  it("refreshes a loaded archived list after an archive mutation commits", async () => {
    const listThreads = vi.fn(async (query = {}) => ({
      representation: "summary.v1" as const,
      data: query.archived ? [] : [thread],
      nextCursor: null,
    }));
    const listThreadMetadata = vi.fn(async () => ({ data: [] }));
    const archiveThread = vi.fn(async () => undefined);
    const store = createWorkbenchStore();
    store.setState({
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
    });
    const commands = new WorkbenchCommands(
      client({ archiveThread, listThreadMetadata, listThreads }),
      store,
      () => "request-1",
    );

    await commands.hydrateArchivedThreads();
    expect(listThreads).toHaveBeenCalledTimes(1);

    await commands.archiveThread(thread.id);
    await vi.waitFor(() => expect(listThreads).toHaveBeenCalledTimes(2));
    expect(listThreads).toHaveBeenLastCalledWith({ archived: true, limit: 100 });
    expect(store.getState().threads[thread.id]).toBeUndefined();
  });

  it("renames without activation, updates pin metadata, and archives through complete cleanup", async () => {
    const renamed = { ...thread, id: "other", name: "Renamed" };
    const fallback = { ...thread, id: "fallback", name: "Fallback" };
    const renameThread = vi.fn(async () => undefined);
    const readThread = vi.fn(async () => renamed);
    const setThreadPinned = vi.fn(async () => ({ threadId: "other", pinned: true }));
    const archiveThread = vi.fn(async () => undefined);
    const store = createWorkbenchStore();
    store.setState({
      threads: { other: { ...thread, id: "other" }, fallback },
      threadOrder: ["other", "fallback"],
      activeThreadId: "fallback",
      placements: {
        other: { threadId: "other", target: { type: "temporary" }, revision: 0, updatedAt: 0 },
      },
      compactingThreadIds: { other: true },
      contextUsageByThread: {
        other: { activeContextTokens: 1, autoCompactScopeTokens: 1 },
      },
      interactions: {
        pending: {
          id: "pending",
          expiresAtMs: 1_800_000_000_000,
          kind: "commandApproval",
          threadId: "other",
          turnId: "turn-1",
          itemId: "item-1",
        },
      },
    });
    const commands = new WorkbenchCommands(
      client({ renameThread, readThread, setThreadPinned, archiveThread }),
      store,
      () => "request-1",
    );

    await commands.renameThread("other", "Renamed");
    expect(store.getState().activeThreadId).toBe("fallback");
    expect(store.getState().threads.other).toBe(renamed);
    await commands.setThreadPinned("other", true);
    expect(store.getState().threadMetadata.other.pinned).toBe(true);

    store.setState({ activeThreadId: "other" });
    await commands.archiveThread("other");
    const state = store.getState();
    expect(state.threads.other).toBeUndefined();
    expect(state.activeThreadId).toBeNull();
    expect(state.placements.other).toBeUndefined();
    expect(state.compactingThreadIds.other).toBeUndefined();
    expect(state.contextUsageByThread.other).toBeUndefined();
    expect(state.interactions.pending).toBeUndefined();
  });

  it("activates an authoritative fork and copies the source placement", async () => {
    const fork = { ...thread, id: "fork-id", name: "Fork" };
    const target = { type: "task" as const, projectId: "project-1", taskId: "task-1" };
    const forkThread = vi.fn(async () => fork);
    const movePlacement = vi.fn(async (threadId: string) => ({
      threadId,
      target,
      revision: 1,
      updatedAt: 2,
    }));
    const store = createWorkbenchStore();
    store.setState({
      threads: { source: { ...thread, id: "source" } },
      threadOrder: ["source"],
      activeThreadId: "source",
      placements: {
        source: { threadId: "source", target, revision: 7, updatedAt: 1 },
      },
    });

    await new WorkbenchCommands(
      client({ forkThread, movePlacement }),
      store,
      () => "request-1",
    ).forkThread("source");

    expect(forkThread).toHaveBeenCalledWith("source", {}, "request-1");
    expect(store.getState().activeThreadId).toBe("fork-id");
    expect(store.getState().placements["fork-id"].target).toEqual(
      store.getState().placements.source.target,
    );
  });

  it("retains a valid fork when placement copy fails and exposes the safe code", async () => {
    const fork = { ...thread, id: "fork-id", name: "Fork" };
    const movePlacement = vi.fn(async () => {
      throw new LocalApiError(503, { code: "placement_copy_failed", message: "failed" });
    });
    const store = createWorkbenchStore();
    store.setState({
      threads: { source: { ...thread, id: "source" } },
      threadOrder: ["source"],
      placements: {
        source: { threadId: "source", target: { type: "temporary" }, revision: 1, updatedAt: 1 },
      },
    });
    const commands = new WorkbenchCommands(
      client({ forkThread: vi.fn(async () => fork), movePlacement }),
      store,
      () => "request-1",
    );

    await expect(commands.forkThread("source")).rejects.toMatchObject({
      code: "placement_copy_failed",
    });
    expect(store.getState().threads["fork-id"]).toBe(fork);
    expect(store.getState().activeThreadId).toBe("fork-id");
    expect(store.getState().failure).toBeNull();
    expect(store.getState().placementFailure?.code).toBe("placement_copy_failed");
  });

  it("replaces rollback history only after the authoritative request succeeds", async () => {
    const old = {
      ...thread,
      id: "t",
      turns: [{ id: "old", state: "completed" as const, items: [] }],
    };
    const authoritativeRollback = {
      ...old,
      turns: [{ id: "kept", state: "completed" as const, items: [] }],
    };
    const rollbackThread = vi.fn(async () => authoritativeRollback);
    const store = createWorkbenchStore();
    store.setState({ threads: { t: old }, threadOrder: ["t"], activeThreadId: "t" });
    const commands = new WorkbenchCommands(
      client({ rollbackThread }),
      store,
      () => "rollback-1",
    );

    await commands.rollbackLastTurn("t");
    expect(rollbackThread).toHaveBeenCalledWith("t", { numTurns: 1 }, "rollback-1");
    expect(store.getState().threads.t.turns).toEqual(authoritativeRollback.turns);

    const beforeFailure = store.getState().threads.t;
    rollbackThread.mockRejectedValueOnce(
      new LocalApiError(503, { code: "rollback_failed", message: "failed" }),
    );
    await expect(commands.rollbackLastTurn("t")).rejects.toMatchObject({
      code: "rollback_failed",
    });
    expect(store.getState().threads.t).toBe(beforeFailure);
  });

  it("restores an authoritative thread without activating it", async () => {
    const restored = { ...thread, id: "archived", name: "Restored" };
    const unarchiveThread = vi.fn(async () => restored);
    const restoredPlacement = {
      threadId: "archived",
      target: { type: "temporary" as const },
      revision: 4,
      updatedAt: 5,
    };
    const readPlacement = vi.fn(async () => restoredPlacement);
    const listThreadMetadata = vi.fn(async () => ({
      data: [{ threadId: "archived", pinned: true }],
    }));
    const store = createWorkbenchStore();
    store.setState({
      threads: { active: { ...thread, id: "active" } },
      threadOrder: ["active"],
      activeThreadId: "active",
      archivedThreads: { archived: restored },
      archivedThreadOrder: ["archived"],
    });
    const commands = new WorkbenchCommands(
      client({ unarchiveThread, readPlacement, listThreadMetadata }),
      store,
      () => "unarchive-1",
    );

    await commands.unarchiveThread("archived");
    expect(unarchiveThread).toHaveBeenCalledWith("archived", "unarchive-1");
    expect(store.getState().threads.archived).toBe(restored);
    expect(store.getState().archivedThreads.archived).toBeUndefined();
    expect(store.getState().activeThreadId).toBe("active");
    expect(store.getState().placements.archived).toBe(restoredPlacement);
    expect(store.getState().threadMetadata.archived.pinned).toBe(true);
  });

  // Unarchive 事件恢复：证明取消归档补读并拒绝随后 archive/gap/sign-out 的旧结果；事件到 lifecycle 接线变化触发。
// 延迟补读由 case 控制；prototype spy 用 onTestFinished 恢复，不把窗口事件样本当真实多窗口证明。
  it("hydrates an authoritative thread after a multi-window unarchive event", async () => {
    const restored = { ...thread, id: "restored", name: "Restored" };
    const readThreadHistory = vi.fn(async () => ({
      representation: "history.v1" as const,
      thread: restored,
      nextCursor: null,
      activeTurnId: null,
    }));
    const restoredPlacement = {
      threadId: "restored",
      target: { type: "temporary" as const },
      revision: 2,
      updatedAt: 3,
    };
    const readPlacement = vi.fn(async () => restoredPlacement);
    const listThreadMetadata = vi.fn(async () => ({
      data: [{ threadId: "restored", pinned: false }],
    }));
    const store = createWorkbenchStore();
    store.setState({
      threads: { active: { ...thread, id: "active" } },
      threadOrder: ["active"],
      activeThreadId: "active",
    });
    const commands = new WorkbenchCommands(
      client({ readThreadHistory, readPlacement, listThreadMetadata }),
      store,
    );

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: "restored" },
    });

    await vi.waitFor(() => expect(store.getState().threads.restored).toBe(restored));
    expect(readThreadHistory).toHaveBeenCalledWith("restored");
    expect(store.getState().threads.restored).toBe(restored);
    expect(store.getState().activeThreadId).toBe("active");
    expect(store.getState().placements.restored).toBe(restoredPlacement);
    expect(store.getState().threadMetadata.restored.pinned).toBe(false);
  });

  it("keeps an unarchived thread usable when its uncached placement read fails", async () => {
    const restored = { ...thread, id: "restored", name: "Restored" };
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      readThreadHistory: vi.fn(async () => threadHistoryPage(restored)),
      readPlacement: vi.fn(async () => {
        throw new Error("placement unavailable");
      }),
      listThreadMetadata: vi.fn(async () => ({
        data: [{ threadId: restored.id, pinned: false }],
      })),
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: restored.id },
    });

    await vi.waitFor(() => expect(store.getState().threads[restored.id]).toBe(restored));
    expect(store.getState().placements[restored.id]).toBeUndefined();
    expect(store.getState().placementFailure?.code).toBe("placement_request_failed");
    expect(store.getState().failure).toBeNull();
  });

  it("does not hydrate when one event batch unarchives then archives the same thread", () => {
    const readThreadHistory = vi.fn(async () => threadHistoryPage({ ...thread, id: "raced" }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ readThreadHistory }), store);

    commands.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "thread.unarchived",
        payload: { threadId: "raced" },
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 3,
        kind: "thread.archived",
        payload: { threadId: "raced" },
      },
    ]);

    expect(readThreadHistory).not.toHaveBeenCalled();
    expect(store.getState().threads.raced).toBeUndefined();
  });

  it("discards an in-flight unarchive hydration after a newer archive event", async () => {
    let resolveRead!: (value: ReturnType<typeof threadHistoryPage>) => void;
    let resolveMetadata!: (value: { data: [{ threadId: string; pinned: boolean }] }) => void;
    let resolvePlacement!: (value: {
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }) => void;
    const restored = { ...thread, id: "raced", name: "Restored" };
    const readThreadHistory = vi.fn(() => new Promise<ReturnType<typeof threadHistoryPage>>((resolve) => {
      resolveRead = resolve;
    }));
    const listThreadMetadata = vi.fn(() => new Promise<{
      data: [{ threadId: string; pinned: boolean }];
    }>((resolve) => {
      resolveMetadata = resolve;
    }));
    const readPlacement = vi.fn(() => new Promise<{
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }>((resolve) => {
      resolvePlacement = resolve;
    }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({ readThreadHistory, listThreadMetadata, readPlacement }),
      store,
    );

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: "raced" },
    });
    await vi.waitFor(() => expect(readThreadHistory).toHaveBeenCalledWith("raced"));
    resolveRead(threadHistoryPage(restored));
    await vi.waitFor(() => {
      expect(listThreadMetadata).toHaveBeenCalledWith(["raced"]);
      expect(readPlacement).toHaveBeenCalledWith("raced");
    });

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "thread.archived",
      payload: { threadId: "raced" },
    });
    resolveMetadata({ data: [{ threadId: "raced", pinned: true }] });
    resolvePlacement({
      threadId: "raced",
      target: { type: "temporary" },
      revision: 2,
      updatedAt: 3,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().threads.raced).toBeUndefined();
    expect(store.getState().threadMetadata.raced).toBeUndefined();
    expect(store.getState().placements.raced).toBeUndefined();
  });

  it("discards in-flight unarchive details when an event gap triggers authoritative resync", async () => {
    let resolveRead!: (value: ReturnType<typeof threadHistoryPage>) => void;
    let resolveMetadata!: (value: { data: [{ threadId: string; pinned: boolean }] }) => void;
    let resolvePlacement!: (value: {
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }) => void;
    const restored = { ...thread, id: "raced", name: "Restored" };
    const readThreadHistory = vi.fn(() => new Promise<ReturnType<typeof threadHistoryPage>>((resolve) => {
      resolveRead = resolve;
    }));
    const listThreadMetadata = vi.fn((threadIds: string[]) => {
      if (!threadIds.includes("raced")) return Promise.resolve({ data: [] });
      return new Promise<{ data: [{ threadId: string; pinned: boolean }] }>((resolve) => {
        resolveMetadata = resolve;
      });
    });
    const readPlacement = vi.fn(() => new Promise<{
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }>((resolve) => {
      resolvePlacement = resolve;
    }));
    const listThreads = vi.fn(async () => ({
      representation: "summary.v1" as const,
      data: [],
      nextCursor: null,
    }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({ readThreadHistory, listThreadMetadata, readPlacement, listThreads }),
      store,
    );

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: "raced" },
    });
    await vi.waitFor(() => expect(readThreadHistory).toHaveBeenCalledWith("raced"));
    resolveRead(threadHistoryPage(restored));
    await vi.waitFor(() => {
      expect(listThreadMetadata).toHaveBeenCalledWith(["raced"]);
      expect(readPlacement).toHaveBeenCalledWith("raced");
    });

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 3,
      revision: 4,
      kind: "runtime.stateChanged",
      payload: { state: "ready" },
    });
    await commands.resync(3);
    expect(store.getState().threadOrder).toEqual([]);
    resolveMetadata({ data: [{ threadId: "raced", pinned: true }] });
    resolvePlacement({
      threadId: "raced",
      target: { type: "temporary" },
      revision: 2,
      updatedAt: 3,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().threads.raced).toBeUndefined();
    expect(store.getState().threadMetadata.raced).toBeUndefined();
    expect(store.getState().placements.raced).toBeUndefined();
  });

  it("ignores stale unarchive detail rejection after signed-out hydration", async (context) => {
    const hydration = vi.spyOn(ThreadLifecycleCommands.prototype, "scheduleHydration");
    context.onTestFinished(() => hydration.mockRestore());
    let resolveRead!: (value: ReturnType<typeof threadHistoryPage>) => void;
    let rejectMetadata!: (reason: Error) => void;
    let resolvePlacement!: (value: {
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }) => void;
    const restored = { ...thread, id: "raced", name: "Restored" };
    const readThreadHistory = vi.fn(() => new Promise<ReturnType<typeof threadHistoryPage>>((resolve) => {
      resolveRead = resolve;
    }));
    const listThreadMetadata = vi.fn(() => new Promise<{
      data: [{ threadId: string; pinned: boolean }];
    }>((_resolve, reject) => {
      rejectMetadata = reject;
    }));
    const readPlacement = vi.fn(() => new Promise<{
      threadId: string;
      target: { type: "temporary" };
      revision: number;
      updatedAt: number;
    }>((resolve) => {
      resolvePlacement = resolve;
    }));
    const signedOutSnapshot: ProductSnapshot = {
      ...snapshot,
      state: "signedOut",
      account: {
        authenticated: false,
        access: "signedOut",
        capabilities: [],
      },
    };
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({
        readThreadHistory,
        listThreadMetadata,
        readPlacement,
        snapshot: vi.fn(async () => signedOutSnapshot),
      }),
      store,
    );

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: "raced" },
    });
    await vi.waitFor(() => expect(readThreadHistory).toHaveBeenCalledWith("raced"));
    resolveRead(threadHistoryPage(restored));
    await vi.waitFor(() => {
      expect(listThreadMetadata).toHaveBeenCalledWith(["raced"]);
      expect(readPlacement).toHaveBeenCalledWith("raced");
    });

    await commands.hydrate();
    rejectMetadata(new Error("stale details failed"));
    resolvePlacement({
      threadId: "raced",
      target: { type: "temporary" },
      revision: 2,
      updatedAt: 3,
    });
    expect(hydration).toHaveBeenCalledOnce();
    await hydration.mock.results[0].value;

    expect(store.getState().rootState).toBe("signedOut");
    expect(store.getState().threads.raced).toBeUndefined();
    expect(store.getState().threadMetadata.raced).toBeUndefined();
    expect(store.getState().placements.raced).toBeUndefined();
    expect(store.getState().failure).toBeNull();
  });
  // Compact 投影：证明设置委托、立即 busy/去重和原生完成事件清理；compact 设置与事件接线变化触发。
  it("hydrates and persistently updates native auto-compact settings", async () => {
    const updateAutoCompactSettings = vi.fn(async () => ({
      enabled: true,
      thresholdTokens: 70_000,
      scope: "bodyAfterPrefix" as const,
    }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(
      client({ updateAutoCompactSettings }),
      store,
      () => "settings-1",
    );
    await commands.hydrate();
    expect(store.getState().autoCompactSettings).toMatchObject({
      thresholdTokens: 80_000,
      scope: "total",
    });

    const update = commands.updateAutoCompactSettings({
      enabled: true,
      thresholdTokens: 70_000,
      scope: "bodyAfterPrefix",
    });
    expect(store.getState().savingAutoCompactSettings).toBe(true);
    await update;
    expect(updateAutoCompactSettings).toHaveBeenCalledWith(
      {
        enabled: true,
        thresholdTokens: 70_000,
        scope: "bodyAfterPrefix",
      },
      "settings-1",
    );
    expect(store.getState().autoCompactSettings?.scope).toBe("bodyAfterPrefix");
    expect(store.getState().savingAutoCompactSettings).toBe(false);
  });
  it("shows compacting immediately, suppresses duplicates, and clears on native completion", async () => {
    let accept!: () => void;
    const compactThread = vi.fn(
      () => new Promise<void>((resolve) => { accept = resolve; }),
    );
    const store = createWorkbenchStore();
    store.setState({
      rootState: "ready",
      threads: { "thread-1": thread },
      threadOrder: ["thread-1"],
      activeThreadId: "thread-1",
    });
    const commands = new WorkbenchCommands(
      client({ compactThread }),
      store,
      () => "compact-1",
    );

    const first = commands.compactThread("thread-1");
    const duplicate = commands.compactThread("thread-1");
    expect(store.getState().compactingThreadIds).toEqual({ "thread-1": true });
    expect(compactThread).toHaveBeenCalledTimes(1);
    accept();
    await Promise.all([first, duplicate]);
    expect(store.getState().compactingThreadIds["thread-1"]).toBe(true);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.compactionChanged",
      payload: { threadId: "thread-1", compacting: false },
    });
    expect(store.getState().compactingThreadIds).toEqual({});
  });

  it("clears compacting after a stable command failure without changing the thread", async () => {
    const compactThread = vi.fn(async () => {
      throw new LocalApiError(502, {
        code: "runtime_request_failed",
        message: "failed",
      });
    });
    const store = createWorkbenchStore();
    store.setState({
      rootState: "ready",
      threads: { "thread-1": thread },
      threadOrder: ["thread-1"],
      activeThreadId: "thread-1",
    });
    const before = store.getState().threads["thread-1"];
    const commands = new WorkbenchCommands(client({ compactThread }), store);

    await expect(commands.compactThread("thread-1")).rejects.toMatchObject({
      code: "runtime_request_failed",
    });
    expect(store.getState().compactingThreadIds).toEqual({});
    expect(store.getState().threads["thread-1"]).toBe(before);
    expect(store.getState().failure?.code).toBe("runtime_request_failed");
  });

  it("projects native context usage without triggering client-side compaction", () => {
    const compactThread = vi.fn();
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ compactThread }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.contextUsageUpdated",
      payload: {
        threadId: "thread-1",
        usage: {
          activeContextTokens: 115_200,
          autoCompactScopeTokens: 115_200,
          autoCompactScopeLimit: 115_200,
          fullContextWindowLimit: 128_000,
          tokensUntilCompaction: 0,
        },
      },
    });

    expect(store.getState().contextUsageByThread["thread-1"]).toMatchObject({
      activeContextTokens: 115_200,
      tokensUntilCompaction: 0,
    });
    expect(compactThread).not.toHaveBeenCalled();
  });
  // Workspace 协同：证明项目/group/placement 投影、冲突刷新及背景刷新不污染命令失败；workspace facade 变化触发。
  it("hydrates projects, tasks, and native thread placements without duplicating threads", async () => {
    const api = client();
    const store = createWorkbenchStore();
    await new WorkbenchCommands(api, store, () => "request-1").hydrate();

    expect(store.getState()).toMatchObject({
      projectOrder: ["project-1"],
      activeProjectId: "project-1",
      threadOrder: ["thread-1"],
    });
    expect(store.getState().projects["project-1"].name).toBe("Alpha");
    expect(store.getState().tasksByProject["project-1"][0].id).toBe("task-1");
    expect(store.getState().placements["thread-1"]).toMatchObject({
      revision: 5,
      target: { type: "task", taskId: "task-1" },
    });
    expect(Object.keys(store.getState().threads)).toEqual(["thread-1"]);
  });

  it("recovers the active project independently from the active conversation", async () => {
    const projectTwo = {
      id: "project-2",
      name: "Beta",
      root: "\\\\?\\D:\\work\\beta",
      createdAt: 1,
      updatedAt: 2,
    };
    const betaThread = { ...thread, cwd: "D:\\work\\beta" };
    const api = client({
      listProjects: vi.fn(async () => ({
        data: [
          { id: "project-1", name: "Alpha", root: "D:/work/alpha", createdAt: 1, updatedAt: 2 },
          projectTwo,
        ],
      })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [betaThread], nextCursor: null,
      })),
      listTasks: vi.fn(async () => ({ data: [] })),
      readPlacement: vi.fn(async () => ({
        threadId: betaThread.id,
        target: { type: "temporary" as const },
        revision: 0,
        updatedAt: 0,
      })),
    });
    const store = createWorkbenchStore();

    await new WorkbenchCommands(api, store).hydrate();

    expect(store.getState().activeProjectId).toBe("project-1");
  });

  it("switches project context and refreshes integrations when a conversation is selected", async () => {
    const alpha = thread;
    const beta = { ...thread, id: "thread-2", cwd: "D:/work/beta" };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      activeProjectId: "project-1",
      activeThreadId: alpha.id,
      projectOrder: ["project-1", "project-2"],
      projects: {
        "project-1": { id: "project-1", name: "Alpha", root: alpha.cwd, createdAt: 1, updatedAt: 1 },
        "project-2": { id: "project-2", name: "Beta", root: beta.cwd, createdAt: 1, updatedAt: 1 },
      },
      threadOrder: [alpha.id, beta.id],
      threads: { [alpha.id]: alpha, [beta.id]: beta },
    });
    const readThreadSkillDefaults = vi.fn(async (threadId: string) => ({
      threadId,
      revision: 0,
      skills: [],
    }));
    const readThreadPluginGrants = vi.fn(async (threadId: string) => ({
      threadId,
      revision: 0,
      grants: [],
    }));
    store.setState({ serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readThreadSkillDefaults,
      readThreadPluginGrants,
    }), store);

    commands.selectThread(beta.id);

    expect(store.getState()).toMatchObject({
      activeProjectId: "project-2",
      activeThreadId: beta.id,
    });
    await vi.waitFor(() => {
      expect(readThreadSkillDefaults).toHaveBeenCalledWith(beta.id);
      expect(readThreadPluginGrants).toHaveBeenCalledWith(beta.id);
    });
  });

  it("preserves unrelated draft placement and refreshes authority after a revision conflict", async () => {
    const target: PlacementTarget = {
      type: "task",
      projectId: "project-1",
      taskId: "task-2",
    };
    const movePlacement = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "placement_revision_conflict",
        message: "stale",
      });
    });
    const readPlacement = vi.fn(async () => ({
      threadId: "thread-1",
      target: { type: "projectRoot" as const, projectId: "project-1" },
      revision: 8,
      updatedAt: 9,
    }));
    const api = client({ movePlacement, readPlacement });
    const store = createWorkbenchStore();
    store.setState({
      rootState: "ready",
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "temporary" },
          revision: 7,
          updatedAt: 7,
        },
      },
    });
    const commands = new WorkbenchCommands(api, store, () => "placement-1");
    commands.setDraftPlacement(target);

    await expect(commands.movePlacement("thread-1", target)).rejects.toMatchObject({
      code: "placement_revision_conflict",
    });

    expect(movePlacement).toHaveBeenCalledWith(
      "thread-1",
      { target, expectedRevision: 7 },
      "placement-1",
    );
    expect(readPlacement).toHaveBeenCalledWith("thread-1");
    expect(store.getState().placements["thread-1"].revision).toBe(8);
    expect(store.getState().draftPlacement).toEqual(target);
    expect(store.getState().placementFailure?.code).toBe("placement_revision_conflict");
  });

  it("coalesces workspace events onto one authoritative refresh", async () => {
    let finish!: () => void;
    const listProjects = vi.fn(
      () => new Promise<{ data: [] }>((resolve) => { finish = () => resolve({ data: [] }); }),
    );
    const api = client({ listProjects });
    const store = createWorkbenchStore();
    store.setState({ rootState: "ready" });
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    commands.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "workspace.updated",
        payload: { scope: "project", projectId: "project-1" },
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 3,
        kind: "workspace.updated",
        payload: { scope: "task", taskId: "task-1" },
      },
    ]);

    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledTimes(1));
    finish();
    await vi.waitFor(() => expect(store.getState().lastSequence).toBe(2));
  });

  it("does not publish a background workspace refresh failure as a command error", async () => {
    const listProjects = vi.fn(async () => {
      throw new Error("workspace refresh unavailable");
    });
    const store = createWorkbenchStore();
    store.setState({ rootState: "ready" });
    const commands = new WorkbenchCommands(client({ listProjects }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "workspace.updated",
      payload: { scope: "task", taskId: "task-1" },
    });

    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
    await expect(listProjects.mock.results[0].value).rejects.toThrow("workspace refresh unavailable");
    expect(store.getState().failure).toBeNull();
  });

  it("does not report a failed file refresh after a Project was removed successfully", async () => {
    const removal = deferred<void>();
    const removeProject = vi.fn(() => removal.promise);
    const readFileInvalidations = vi.fn(async () => {
      throw Object.assign(new Error("project no longer exists"), { code: "request_failed" });
    });
    const listProjects = vi.fn(async () => ({ data: [] }));
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      projects: {
        "project-1": {
          id: "project-1",
          name: "Alpha",
          root: "D:/work/alpha",
          createdAt: 1,
          updatedAt: 2,
        },
      },
      projectOrder: ["project-1"],
      activeProjectId: "project-1",
    });
    const commands = new WorkbenchCommands(client({
      listProjects,
      readFileInvalidations,
      removeProject,
    }), store, (prefix) => `${prefix}-request`);

    const pendingRemoval = commands.removeProject("project-1");
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "workspace.updated",
      payload: { scope: "project", projectId: "project-1" },
    });

    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
    expect(readFileInvalidations).not.toHaveBeenCalled();
    expect(store.getState().failure).toBeNull();

    removal.resolve(undefined);
    await pendingRemoval;
    expect(store.getState().projects["project-1"]).toBeUndefined();
    expect(store.getState().failure).toBeNull();
  });

  it("exposes group-named mutations and updates task collections immutably", async () => {
    const parent: TaskResource = {
      id: "parent",
      projectId: "project-1",
      parentTaskId: null,
      title: "Parent",
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const child: TaskResource = {
      ...parent,
      id: "child",
      parentTaskId: "parent",
      title: "Child",
    };
    const created: TaskResource = {
      ...parent,
      id: "group-1",
      parentTaskId: "parent",
      title: "Created",
    };
    const createTask = vi.fn(async () => created);
    const renameTask = vi.fn(async (_id, title: string) => ({ ...created, title }));
    const moveTask = vi.fn(async (_id, parentTaskId: string | null) => ({
      ...created,
      parentTaskId,
    }));
    const archiveTask = vi.fn(async () => undefined);
    const fileMutation = vi.fn();
    const api = client({ createTask, renameTask, moveTask, archiveTask });
    Object.assign(api, { fileMutation });
    const store = createWorkbenchStore();
    const initialTasks = [parent, child];
    store.setState({ tasksByProject: { "project-1": initialTasks } });
    let sequence = 0;
    const commands = new WorkbenchCommands(api, store, (prefix) => `${prefix}-${++sequence}`);

    await commands.createGroup("project-1", "parent", "Created");
    expect(createTask).toHaveBeenCalledWith(
      "project-1",
      { id: "group-1", parentTaskId: "parent", title: "Created" },
      "group-1",
    );
    expect(store.getState().tasksByProject).not.toBe(initialTasks);
    expect(store.getState().tasksByProject["project-1"]).not.toBe(initialTasks);

    const afterCreate = store.getState().tasksByProject;
    await commands.renameGroup("group-1", "Renamed");
    expect(renameTask).toHaveBeenCalledWith("group-1", "Renamed", "task-rename-2");
    expect(store.getState().tasksByProject).not.toBe(afterCreate);
    expect(store.getState().tasksByProject["project-1"].at(-1)?.title).toBe("Renamed");

    await commands.moveGroup("group-1", null);
    expect(moveTask).toHaveBeenCalledWith("group-1", null, "task-move-3");
    expect(store.getState().tasksByProject["project-1"].at(-1)?.parentTaskId).toBeNull();

    await commands.archiveGroup("parent", "reparentChildren");
    expect(archiveTask).toHaveBeenCalledWith(
      "parent",
      "reparentChildren",
      "task-archive-4",
    );
    expect(store.getState().tasksByProject["project-1"].map((task) => task.id)).toEqual([
      "child",
      "group-1",
    ]);
    expect(store.getState().tasksByProject["project-1"][0].parentTaskId).toBeNull();
    expect(fileMutation).not.toHaveBeenCalled();
  });

  it("archives a group subtree locally without mutating the previous task array", async () => {
    const tasks = [
      { id: "root", parentTaskId: null },
      { id: "child", parentTaskId: "root" },
      { id: "grandchild", parentTaskId: "child" },
      { id: "sibling", parentTaskId: null },
    ].map(({ id, parentTaskId }) => ({
      id,
      projectId: "project-1",
      parentTaskId,
      title: id,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    } satisfies TaskResource));
    const api = client({ archiveTask: vi.fn(async () => undefined) });
    const store = createWorkbenchStore();
    store.setState({ tasksByProject: { "project-1": tasks } });

    await new WorkbenchCommands(api, store, () => "archive-1")
      .archiveGroup("root", "archiveSubtree");

    expect(store.getState().tasksByProject["project-1"].map((task) => task.id)).toEqual([
      "sibling",
    ]);
    expect(tasks.map((task) => task.id)).toEqual([
      "root",
      "child",
      "grandchild",
      "sibling",
    ]);
  });

  it("moves a conversation to a group using the authoritative placement revision", async () => {
    const moved = {
      threadId: "thread-1",
      target: { type: "task" as const, projectId: "project-1", taskId: "group-2" },
      revision: 12,
      updatedAt: 12,
    };
    const movePlacement = vi.fn(async () => moved);
    const api = client({ movePlacement });
    const store = createWorkbenchStore();
    store.setState({
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "task", projectId: "project-1", taskId: "group-1" },
          revision: 11,
          updatedAt: 11,
        },
      },
    });
    const commands = new WorkbenchCommands(api, store, () => "placement-1");

    await commands.moveThreadToGroup("thread-1", "project-1", "group-2");

    expect(movePlacement).toHaveBeenCalledWith(
      "thread-1",
      {
        target: { type: "task", projectId: "project-1", taskId: "group-2" },
        expectedRevision: 11,
      },
      "placement-1",
    );
    expect(store.getState().placements["thread-1"]).toEqual(moved);
  });

  // 项目文件分页：证明按需读取、逐项目 latest-wins 与成功全扫才重置；file refresh/search gate 变化触发，不读真实磁盘。
  it("loads Project file pages and searches on demand with per-Project latest-wins gates", async () => {
    const olderPage = deferred<Awaited<ReturnType<LocalApiClient["listFiles"]>>>();
    const newerPage = {
      rootKey: "project:project-1",
      directory: "src",
      entries: [{
        rootKey: "project:project-1",
        relativePath: "src/new.ts",
        name: "new.ts",
        kind: "file" as const,
        size: 2,
        modifiedAt: null,
      }],
      newEntries: ["src/new.ts"],
      nextOffset: 2,
      revision: "new",
    };
    const listFiles = vi.fn()
      .mockImplementationOnce(() => olderPage.promise)
      .mockResolvedValueOnce(newerPage)
      .mockResolvedValueOnce({
        ...newerPage,
        entries: [
          { ...newerPage.entries[0] },
          { ...newerPage.entries[0], relativePath: "src/next.ts", name: "next.ts" },
        ],
        newEntries: ["src/next.ts"],
        nextOffset: null,
        revision: "new",
      });
    const searchFiles = vi.fn()
      .mockResolvedValueOnce({ query: "old", matches: [] })
      .mockResolvedValueOnce({
        query: "new",
        matches: [{
          rootKey: "project:project-1",
          relativePath: "src/new.ts",
          name: "new.ts",
          kind: "file" as const,
          score: 1,
          indices: [0, 1, 2],
        }],
      });
    const api = client({ listFiles, searchFiles });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store);

    const first = commands.loadProjectFiles("project-1", "src", 0, 1);
    await commands.loadProjectFiles("project-1", "src", 0, 1);
    olderPage.resolve({ ...newerPage, revision: "old" });
    await first;
    await commands.loadProjectFiles("project-1", "src", 2, 2);
    const firstSearch = commands.searchProjectFiles("project-1", "old");
    const secondSearch = commands.searchProjectFiles("project-1", "new");
    await Promise.all([firstSearch, secondSearch]);

    expect(store.getState().filePagesByRoot["project:project-1"].src).toMatchObject({
      revision: "new",
      nextOffset: null,
    });
    expect(store.getState().filePagesByRoot["project:project-1"].src.entries
      .map((entry) => entry.relativePath)).toEqual(["src/new.ts", "src/next.ts"]);
    expect(store.getState().fileSearchByRoot["project:project-1"].query).toBe("new");
  });
















  it.each(["success", "confirmed", "running", "failure"])("refreshes only a confirmed interrupt (%s)", async (mode) => {
    const store = createWorkbenchStore();
    const background: ThreadResource = { ...thread, turns: [{ id: "turn-done", state: "inProgress", items: [] }] };
    store.setState({ account: active, serviceInstanceId: "service-1", threads: { [thread.id]: background },
      projects: { project: { id: "project", name: "Alpha", root: thread.cwd, createdAt: 1, updatedAt: 1 } },
    });
    const pending = deferred<void>();
    const commands = new WorkbenchCommands(client({
      interruptTurn: vi.fn(() => pending.promise),
      readThreadHistory: vi.fn(async () => threadHistoryPage({ ...background, turns: [{ id: "turn-done", state: mode === "running" ? "inProgress" : "completed", items: [] }] })),
    }), store);
    const operation = commands.interruptTurn(thread.id, "turn-done");
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({});
    if (mode === "success") pending.resolve();
    else pending.reject(new LocalApiError(409, { code: mode === "failure" ? "failed" : "turn_no_active", message: "interrupt result" }));
    if (mode === "failure") await expect(operation).rejects.toThrow();
    else await operation;
    expect(store.getState().fileRefreshVersionsByRoot).toEqual(mode === "success" || mode === "confirmed" ? { "project:project": 1 } : {});
    if (mode === "success") {
      commands.acceptEvents([{ serviceInstanceId: "service-1", sequence: 1, revision: 1, kind: "turn/completed", payload: { threadId: thread.id, turn: { id: "turn-done", status: "interrupted", items: [] } } }]);
      expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "project:project": 1 });
    }
  });

  it("refreshes a background shared root once across raw completion and terminal checkpoint", async () => {
    const store = createWorkbenchStore();
    const background: ThreadResource = { ...thread, turns: [{ id: "turn-done", state: "inProgress", items: [] }] };
    store.setState({ account: active, serviceInstanceId: "service-1", activeThreadId: "other",
      threads: { [background.id]: background },
      projects: { project: { id: "project", name: "Alpha", root: background.cwd, createdAt: 1, updatedAt: 1 } },
      placements: { [background.id]: { threadId: background.id, revision: 1, updatedAt: 1, target: { type: "projectRoot", projectId: "project" } } },
    });
    const commands = new WorkbenchCommands(client(), store);
    commands.acceptEvents([
      { serviceInstanceId: "service-1", sequence: 1, revision: 1, kind: "turn/completed", payload: { threadId: background.id, turn: { id: "turn-done", status: "interrupted", items: [] } } },
      { serviceInstanceId: "service-1", sequence: 2, revision: 2, kind: "thread.updated", payload: { threadId: background.id, turnId: "turn-done" } },
    ]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "project:project": 1 });
    expect(store.getState().activeThreadId).toBe("other");
  });

  it("preserves Project file pages and requests refresh without scanning invalidations", async () => {
    const page = {
      rootKey: "project:project-1",
      directory: "",
      entries: [],
      newEntries: [],
      nextOffset: null,
      revision: "one",
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      filePagesByRoot: { "project:project-1": { "": page } },
    });
    const readFileInvalidations = vi.fn(async () => {
      throw Object.assign(new Error("offline"), { code: "invalidation_unavailable" });
    });
    const commands = new WorkbenchCommands(client({
      readFileInvalidations,
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "workspace.updated",
      payload: { scope: "project", projectId: "project-1" },
    });

    expect(readFileInvalidations).not.toHaveBeenCalled();
    expect(store.getState().fileRefreshVersionsByRoot["project:project-1"]).toBe(1);
    expect(store.getState().failure).toBeNull();
    expect(store.getState().filePagesByRoot["project:project-1"]?.[""]).toBe(page);
  });

  it("keeps Project pages until a full-rescan token succeeds, then resets only that Project", async () => {
    const invalidation = deferred<Awaited<ReturnType<LocalApiClient["readFileInvalidations"]>>>();
    const first = {
      rootKey: "project:project-1",
      directory: "",
      entries: [],
      newEntries: [],
      nextOffset: null,
      revision: "one",
    };
    const second = { ...first, rootKey: "project:project-2", revision: "two" };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      serviceInstanceId: "service-1",
      filePagesByRoot: {
        "project:project-1": { "": first },
        "project:project-2": { "": second },
      },
    });
    const commands = new WorkbenchCommands(client({
      readFileInvalidations: vi.fn(() => invalidation.promise),
    }), store);

    const reading = commands.refreshProjectFileInvalidations("project-1");
    expect(store.getState().filePagesByRoot["project:project-1"]?.[""]).toBe(first);

    invalidation.resolve({
      rootKey: "project:project-1",
      revision: 1,
      changedPaths: [],
      fullRescan: true,
    });
    await reading;
    expect(store.getState().fileInvalidationsByRoot["project:project-1"]?.fullRescan).toBe(true);
    expect(store.getState().filePagesByRoot["project:project-1"]).toBeUndefined();
    expect(store.getState().filePagesByRoot["project:project-2"]?.[""]).toBe(second);
  });


  // 可选 Integration：证明目录读取失败局限于 Integration lane 并保留 ready；可选资源 hydration 接线变化触发。
  it("keeps the ready shell when optional Integration resources are unavailable", async () => {
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(async () => {
        throw new LocalApiError(502, {
          code: "integration_catalog_unavailable",
          message: "Integration catalog unavailable.",
        });
      }),
      readIntegrationMcp: vi.fn(async () => {
        throw new LocalApiError(502, {
          code: "integration_mcp_unavailable",
          message: "MCP inventory unavailable.",
        });
      }),
      readThreadSkillDefaults: vi.fn(async () => {
        throw new Error("private Skill defaults unavailable");
      }),
      readThreadPluginGrants: vi.fn(async () => {
        throw new Error("Plugin grants unavailable");
      }),
    }), store);

    await expect(commands.hydrate()).resolves.toBeUndefined();
    expect(store.getState()).toMatchObject({
      rootState: "ready",
      integration: {
        catalog: null,
        mcp: null,
        refreshing: false,
        failure: { code: expect.stringMatching(/^integration_(catalog|mcp)_unavailable$/) },
      },
    });
  });


  // Settings 与 appearance：证明 revision/请求意图/账号 epoch 的事件与 mutation 协同、冲突保留及外观应用次序；
  // settings facade、diagnostics gate 或 appearance 调用变化触发；局部命令规则仍由 owner 测试承接。
  it("hydrates settings authoritatively and applies their appearance", async () => {
    const readSettings = vi.fn(async () => ({
      revision: 7,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: {
        approvalPolicy: "never" as const,
        sandbox: "readOnly" as const,
      },
    }));
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({ readSettings }), store, () => "request-1");

    await commands.hydrate();

    expect(readSettings).toHaveBeenCalledOnce();
    expect(store.getState().settings?.revision).toBe(7);
    expect(document.documentElement.dataset.theme).toBe("catalyst-dark");
    expect(document.documentElement.lang).toBe("en-US");
  });



  it("reuses a settings request ID after an ambiguous failure and retains diagnostics", async () => {
    const updated = {
      revision: 2,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: {
        approvalPolicy: "onRequest" as const,
        sandbox: "workspaceWrite" as const,
      },
    };
    const updateSettings = vi.fn()
      .mockRejectedValueOnce(new Error("transport secret must not surface"))
      .mockResolvedValueOnce(updated);
    const readRuntimeDiagnostics = vi.fn()
      .mockResolvedValueOnce({
        runtime: "catalyst-app-server",
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        productState: "ready" as const,
        platform: "windows",
        architecture: "x64",
        checks: [],
      })
      .mockRejectedValueOnce(new Error("raw diagnostics"));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(
      client({ updateSettings, readRuntimeDiagnostics }),
      store,
      () => "settings-stable-1",
    );
    const request = {
      expectedRevision: 1,
      appearance: updated.appearance,
      privacy: updated.privacy,
      permissions: updated.permissions,
      confirmDangerousAccess: false,
    };

    await expect(commands.updateSettings(request)).rejects.toThrow();
    await commands.updateSettings(request);
    await commands.refreshRuntimeDiagnostics();
    const retained = store.getState().runtimeDiagnostics;
    await expect(commands.refreshRuntimeDiagnostics()).rejects.toThrow();

    expect(updateSettings.mock.calls.map((call) => call[1])).toEqual([
      "settings-stable-1",
      "settings-stable-1",
    ]);
    expect(store.getState().settings).toEqual(updated);
    expect(store.getState().runtimeDiagnostics).toBe(retained);
    expect(store.getState().runtimeDiagnosticsFailure?.code).toBe("runtime_diagnostics_failed");
  });



  it("keeps a revision conflict while applying the next same-revision settings event", async () => {
    const authoritative = {
      revision: 2,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };
    const readSettings = vi.fn(async () => authoritative);
    const updateSettings = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "settings_revision_conflict",
        message: "conflict",
      });
    });
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: {
        ...authoritative,
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
      },
    });
    const commands = new WorkbenchCommands(client({ readSettings, updateSettings }), store);

    await expect(commands.updateSettings({
      expectedRevision: 1,
      appearance: authoritative.appearance,
      privacy: authoritative.privacy,
      permissions: authoritative.permissions,
      confirmDangerousAccess: false,
    })).rejects.toMatchObject({ code: "settings_revision_conflict" });

    expect(readSettings).toHaveBeenCalledOnce();
    expect(store.getState().settings).toEqual(authoritative);
    expect(document.documentElement.dataset.theme).toBe("catalyst-dark");
    expect(store.getState().settingsFailure?.code).toBe("settings_revision_conflict");

    const sameRevision = {
      ...authoritative,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
    };
    expect(commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 3,
      kind: "settings.updated",
      payload: sameRevision,
    })).toBe("applied");

    expect(store.getState().settings).toEqual(sameRevision);
    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("catalyst");
    });
    expect(store.getState().settingsFailure?.code).toBe("settings_revision_conflict");
  });



  it("clears a settings conflict after an explicit local save succeeds", async () => {
    const updated = {
      revision: 3,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settingsFailure: structuredFailure("settings_revision_conflict"),
      settings: { ...updated, revision: 2 },
    });
    const commands = new WorkbenchCommands(client({
      updateSettings: vi.fn(async () => updated),
    }), store);

    await commands.updateSettings({
      expectedRevision: 2,
      appearance: updated.appearance,
      privacy: updated.privacy,
      permissions: updated.permissions,
      confirmDangerousAccess: false,
    });

    expect(store.getState().settings).toEqual(updated);
    expect(store.getState().settingsFailure).toBeNull();
  });



  it("keeps the local mutation owner until HTTP success after a same-revision event", async () => {
    const pending = deferred<Awaited<ReturnType<LocalApiClient["updateSettings"]>>>();
    const eventSettings = {
      revision: 1,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };
    const httpSettings = {
      revision: 2,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: { ...eventSettings, appearance: { theme: "catalyst", language: "zh-CN" } },
    });
    const commands = new WorkbenchCommands(client({
      updateSettings: vi.fn(() => pending.promise),
    }), store);

    const save = commands.updateSettings({
      expectedRevision: 1,
      appearance: httpSettings.appearance,
      privacy: httpSettings.privacy,
      permissions: httpSettings.permissions,
      confirmDangerousAccess: false,
    });
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload: eventSettings,
    });

    expect(store.getState().settings).toEqual(eventSettings);
    expect(store.getState().savingSettings).toBe(true);
    pending.resolve(httpSettings);
    await expect(save).resolves.toEqual(httpSettings);
    expect(store.getState().settings).toEqual(httpSettings);
    expect(store.getState().savingSettings).toBe(false);
    expect(store.getState().settingsFailure).toBeNull();
  });



  it("keeps the local mutation owner through a newer event until HTTP conflict handling", async () => {
    const pending = deferred<Awaited<ReturnType<LocalApiClient["updateSettings"]>>>();
    const external = {
      revision: 2,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };
    const refreshed = {
      ...external,
      appearance: { theme: "catalyst" as const, language: "en-US" as const },
    };
    const readSettings = vi.fn(async () => refreshed);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: { ...external, revision: 1 },
    });
    const commands = new WorkbenchCommands(client({
      readSettings,
      updateSettings: vi.fn(() => pending.promise),
    }), store);

    const save = commands.updateSettings({
      expectedRevision: 1,
      appearance: external.appearance,
      privacy: external.privacy,
      permissions: external.permissions,
      confirmDangerousAccess: false,
    });
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload: external,
    });

    expect(store.getState().settings).toEqual(external);
    expect(store.getState().savingSettings).toBe(true);
    pending.reject(new LocalApiError(409, {
      code: "settings_revision_conflict",
      message: "conflict",
    }));
    await expect(save).rejects.toMatchObject({ code: "settings_revision_conflict" });

    expect(readSettings).toHaveBeenCalledOnce();
    expect(store.getState().settings).toEqual(refreshed);
    expect(store.getState().savingSettings).toBe(false);
    expect(store.getState().settingsFailure?.code).toBe("settings_revision_conflict");
  });



  it("keeps a settings conflict when an older diagnostics success arrives later", async () => {
    const pendingDiagnostics = deferred<RuntimeDiagnosticResource>();
    const authoritative = {
      revision: 2,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: { ...authoritative, revision: 1 },
    });
    const commands = new WorkbenchCommands(client({
      readRuntimeDiagnostics: vi.fn(() => pendingDiagnostics.promise),
      readSettings: vi.fn(async () => authoritative),
      updateSettings: vi.fn(async () => {
        throw new LocalApiError(409, {
          code: "settings_revision_conflict",
          message: "conflict",
        });
      }),
    }), store);

    const diagnosticsRequest = commands.refreshRuntimeDiagnostics();
    await expect(commands.updateSettings({
      expectedRevision: 1,
      appearance: authoritative.appearance,
      privacy: authoritative.privacy,
      permissions: authoritative.permissions,
      confirmDangerousAccess: false,
    })).rejects.toMatchObject({ code: "settings_revision_conflict" });
    pendingDiagnostics.resolve(diagnostics());
    await diagnosticsRequest;

    expect(store.getState().settingsFailure?.code).toBe("settings_revision_conflict");
    expect(store.getState().runtimeDiagnosticsFailure).toBeNull();
    expect(store.getState().runtimeDiagnostics).toEqual(diagnostics());
  });



  it("uses latest-request-wins for interleaved diagnostics", async () => {
    let rejectOlder!: (reason: Error) => void;
    const older = new Promise<RuntimeDiagnosticResource>((_resolve, reject) => {
      rejectOlder = reject;
    });
    const readRuntimeDiagnostics = vi.fn()
      .mockImplementationOnce(() => older)
      .mockResolvedValueOnce(diagnostics("arm64"));
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({ readRuntimeDiagnostics }), store);

    const olderRequest = commands.refreshRuntimeDiagnostics();
    await commands.refreshRuntimeDiagnostics();
    rejectOlder(new Error("old diagnostics failure"));
    await expect(olderRequest).rejects.toThrow("old diagnostics failure");

    expect(store.getState().runtimeDiagnostics).toEqual(diagnostics("arm64"));
    expect(store.getState().runtimeDiagnosticsFailure).toBeNull();
    expect(store.getState().refreshingRuntimeDiagnostics).toBe(false);
  });



  it("discards deferred diagnostics after account epoch changes", async () => {
    const pending = deferred<RuntimeDiagnosticResource>();
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readRuntimeDiagnostics: vi.fn(() => pending.promise),
    }), store);

    const request = commands.refreshRuntimeDiagnostics();
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: { authenticated: false, access: "signedOut", capabilities: [] },
    });
    pending.resolve(diagnostics());
    await request;

    expect(store.getState().runtimeDiagnostics).toBeNull();
    expect(store.getState().refreshingRuntimeDiagnostics).toBe(false);
  });



  it("discards deferred diagnostics after service epoch changes", async () => {
    const pending = deferred<RuntimeDiagnosticResource>();
    const never = new Promise<never>(() => undefined);
    const store = createWorkbenchStore();
    store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(() => never),
      readRuntimeDiagnostics: vi.fn(() => pending.promise),
    }), store);

    const request = commands.refreshRuntimeDiagnostics();
    expect(commands.acceptEvent({
      serviceInstanceId: "service-2",
      sequence: 1,
      revision: 2,
      kind: "runtime.stateChanged",
      payload: { state: "ready" },
    })).toBe("resyncRequired");
    pending.resolve(diagnostics());
    await request;

    expect(store.getState().runtimeDiagnostics).toBeNull();
    expect(store.getState().refreshingRuntimeDiagnostics).toBe(false);
  });



  it("applies authoritative settings.updated events without completing a local save", async () => {
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      savingSettings: true,
      serviceInstanceId: "service-1",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      },
    });
    const commands = new WorkbenchCommands(client(), store);
    const updated = {
      revision: 2,
      appearance: { theme: "catalyst" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };

    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload: updated,
    });

    expect(store.getState().settings).toEqual(updated);
    expect(store.getState().savingSettings).toBe(true);
    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("catalyst");
      expect(document.documentElement.lang).toBe("en-US");
    });
  });

  it("does not let an older Runtime hydration apply appearance after a local save", async () => {
    const hydratedSettings = deferred<{
      revision: number;
      appearance: { theme: "catalyst"; language: "zh-CN" };
      privacy: { showReasoning: boolean };
      permissions: { approvalPolicy: "onRequest"; sandbox: "workspaceWrite" };
    }>();
    const readSettings = vi.fn(() => hydratedSettings.promise);
    const setTheme = vi.spyOn(appearanceHostBridge, "setTheme")
      .mockResolvedValue(undefined);
    const store = createWorkbenchStore();
    const baseline = {
      revision: 1,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: {
        approvalPolicy: "onRequest" as const,
        sandbox: "workspaceWrite" as const,
      },
    };
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: baseline,
    });
    const savedSettings = {
      ...baseline,
      revision: 2,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
    };
    const commands = new WorkbenchCommands(client({
      readSettings,
      updateSettings: vi.fn(async () => savedSettings),
    }), store);

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readSettings).toHaveBeenCalledOnce());
    await commands.updateSettings({
      expectedRevision: 1,
      appearance: savedSettings.appearance,
      privacy: savedSettings.privacy,
      permissions: savedSettings.permissions,
      confirmDangerousAccess: false,
    });
    expect(setTheme).toHaveBeenCalledWith("dark");

    hydratedSettings.resolve(baseline);
    await hydration;

    expect(setTheme.mock.calls.at(-1)).toEqual(["dark"]);
    expect(store.getState().settings).toEqual(savedSettings);
    expect(document.documentElement.dataset.theme).toBe("catalyst-dark");
  });

  it("lets Runtime hydration retain appearance authority when a newer save request fails", async () => {
    const hydratedSettings = deferred<ReturnType<typeof settingsResource>>();
    const readSettings = vi.fn(() => hydratedSettings.promise);
    const setTheme = vi.spyOn(appearanceHostBridge, "setTheme")
      .mockResolvedValue(undefined);
    const store = createWorkbenchStore();
    const baseline = settingsResource(1, "catalyst");
    const hydrated = settingsResource(2, "catalyst-dark");
    store.setState({
      account: active, rootState: "ready", serviceInstanceId: "service-1",
      settings: baseline,
    });
    const commands = new WorkbenchCommands(client({
      readSettings,
      updateSettings: vi.fn(async () => {
        throw new LocalApiError(503, {
          code: "settings_unavailable",
          message: "Settings unavailable.",
        });
      }),
    }), store);

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readSettings).toHaveBeenCalledOnce());
    await expect(commands.updateSettings(settingsRequest(baseline, "catalyst-dark")))
      .rejects.toMatchObject({ code: "settings_unavailable" });
    hydratedSettings.resolve(hydrated);
    await hydration;

    expect(setTheme.mock.calls.at(-1)).toEqual(["dark"]);
    expect(store.getState().settings).toEqual(hydrated);
    expect(store.getState().rootState).toBe("ready");
  });

  it("does not degrade Runtime when a stale active appearance call rejects", async () => {
    const staleAppearance = deferred<void>();
    const setTheme = vi.spyOn(appearanceHostBridge, "setTheme")
      .mockReturnValueOnce(staleAppearance.promise)
      .mockResolvedValueOnce(undefined);
    const baseline = settingsResource(1, "catalyst");
    const hydrated = settingsResource(2, "catalyst-dark");
    const saved = settingsResource(3, "catalyst");
    const store = createWorkbenchStore();
    store.setState({
      account: active, rootState: "ready", serviceInstanceId: "service-1",
      settings: baseline,
    });
    const commands = new WorkbenchCommands(client({
      readSettings: vi.fn(async () => hydrated),
      updateSettings: vi.fn(async () => saved),
    }), store);

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(setTheme).toHaveBeenCalledTimes(1));
    const save = commands.updateSettings(settingsRequest(baseline, "catalyst"));
    await Promise.resolve();
    await Promise.resolve();
    staleAppearance.reject(new Error("stale host failure"));
    await hydration;

    expect(store.getState().rootState).toBe("ready");
    expect(store.getState().settings).not.toEqual(hydrated);
    await save;
    expect(setTheme.mock.calls.at(-1)).toEqual(["light"]);
    expect(store.getState().settings).toEqual(saved);
  });



  it("does not apply appearance from an invalid settings.updated payload", () => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.lang = "zh-CN";
    const store = createWorkbenchStore();
    const settings = {
      revision: 1,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
    };
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings,
    });
    const never = new Promise<never>(() => undefined);
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(() => never),
    }), store);

    expect(commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload: {
        revision: 2,
        appearance: { theme: "DO_NOT_RENDER", language: "en-US" },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never", sandbox: "dangerFullAccess" },
      },
    })).toBe("resyncRequired");

    expect(store.getState().settings).toBe(settings);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.lang).toBe("zh-CN");
  });



  it("keeps a same-batch settings event inert after sign-out", () => {
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      },
    });
    const commands = new WorkbenchCommands(client(), store);

    commands.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "account.updated",
        payload: {
          authenticated: false,
          access: "signedOut",
          accountEpoch: 1,
          authoritySource: "live",
          capabilities: [],
        },
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 3,
        kind: "settings.updated",
        payload: {
          revision: 2,
          appearance: { theme: "catalyst-dark", language: "en-US" },
          privacy: { showReasoning: false },
          permissions: { approvalPolicy: "never", sandbox: "dangerFullAccess" },
        },
      },
    ]);

    expect(store.getState().account.access).toBe("signedOut");
    expect(store.getState().settings).toBeNull();
  });



  it("resyncs instead of throwing for a malformed settings event after same-batch sign-out", () => {
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-1",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      },
    });
    const never = new Promise<never>(() => undefined);
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(() => never),
    }), store);

    const outcome = commands.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "account.updated",
        payload: {
          authenticated: false,
          access: "signedOut",
          accountEpoch: 1,
          authoritySource: "live",
          capabilities: [],
        },
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 3,
        kind: "settings.updated",
        payload: null,
      },
    ]);

    expect(outcome).toBe("resyncRequired");
    expect(store.getState().account.access).toBe("signedOut");
    expect(store.getState().settings).toBeNull();
  });



  it("allocates a new request ID when the settings intent changes after failure", async () => {
    const updateSettings = vi.fn<LocalApiClient["updateSettings"]>(async () => {
      throw new Error("ambiguous transport failure");
    });
    const store = createWorkbenchStore();
    const ids = ["settings-1", "settings-2"];
    const commands = new WorkbenchCommands(
      client({ updateSettings }),
      store,
      () => ids.shift() ?? "unexpected",
    );
    const first = {
      expectedRevision: 1,
      appearance: { theme: "catalyst-dark" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
      confirmDangerousAccess: false,
    };
    const changed = {
      ...first,
      appearance: { theme: "catalyst" as const, language: "en-US" as const },
    };

    await expect(commands.updateSettings(first)).rejects.toThrow();
    await expect(commands.updateSettings(changed)).rejects.toThrow();

    expect(updateSettings.mock.calls.map((call) => call[1])).toEqual([
      "settings-1",
      "settings-2",
    ]);
  });



  it("does not apply a deferred settings refresh after account epoch changes", async () => {
    const pending = deferred<Awaited<ReturnType<LocalApiClient["readSettings"]>>>();
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      savingSettings: true,
      serviceInstanceId: "service-1",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      },
    });
    const commands = new WorkbenchCommands(
      client({ readSettings: vi.fn(() => pending.promise) }),
      store,
    );

    const refresh = commands.refreshSettings();
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    pending.resolve({
      revision: 9,
      appearance: { theme: "catalyst-dark", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "dangerFullAccess" },
    });
    await refresh;

    expect(store.getState().account.access).toBe("signedOut");
    expect(store.getState().settings).toBeNull();
    expect(store.getState().savingSettings).toBe(false);
  });



  it("resyncs instead of applying a deferred settings refresh from an old service", async () => {
    const pending = deferred<Awaited<ReturnType<LocalApiClient["readSettings"]>>>();
    const authoritative = {
      revision: 3,
      appearance: { theme: "catalyst" as const, language: "en-US" as const },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
    };
    const readSettings = vi.fn<LocalApiClient["readSettings"]>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(authoritative);
    const store = createWorkbenchStore();
    store.setState({
      account: active,
      rootState: "ready",
      serviceInstanceId: "service-old",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst", language: "zh-CN" },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
      },
    });
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        serviceInstanceId: "service-new",
        state: "ready" as const,
        privateProtocolVersion: 36,
      })),
      readSettings,
    }), store);

    const staleRefresh = commands.refreshSettings();
    expect(commands.acceptEvent({
      serviceInstanceId: "service-new",
      sequence: 1,
      revision: 2,
      kind: "runtime.stateChanged",
      payload: { state: "ready" },
    })).toBe("resyncRequired");
    pending.resolve({
      revision: 2,
      appearance: { theme: "catalyst-dark", language: "zh-CN" },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
    });
    await staleRefresh;
    await vi.waitFor(() => expect(store.getState().serviceInstanceId).toBe("service-new"));

    expect(store.getState().settings).toEqual(authoritative);
  });

  // PPT Pro 原子入口：证明单次委托后的选择与失败状态归属；PPT Pro facade 接线变化触发，不证明服务端事务。
  it("starts PPT Pro through one Local Backend mutation without selecting an unrelated conversation", async () => {
    const startPptProConversation = vi.fn(async () => ({
      threadId: "thread-ppt",
      turnId: "turn-ppt",
    }));
    const store = createWorkbenchStore();
    store.setState({
      activeProjectId: "project-1",
      activeThreadId: "thread-old",
      threads: { "thread-old": { ...thread, id: "thread-old" } },
      threadOrder: ["thread-old"],
    });
    const commands = new WorkbenchCommands(
      client({ startPptProConversation }),
      store,
      (prefix) => `${prefix}-request`,
    );

    await expect(
      commands.startPptProConversation({
        intake: pptProRequest,
      }),
    ).resolves.toEqual({ threadId: "thread-ppt", turnId: "turn-ppt" });

    expect(startPptProConversation).toHaveBeenCalledWith({
      intake: pptProRequest,
    }, "ppt-pro-conversation-start-request");
    expect(store.getState()).toMatchObject({
      activeProjectId: "project-1",
      activeThreadId: "thread-old",
      threadOrder: ["thread-old"],
    });
  });

  it("keeps existing state and global failure ownership when atomic PPT Pro startup fails", async () => {
    for (const unrelatedFailure of [null, structuredFailure("unrelated_failure")]) {
      const store = createWorkbenchStore();
      store.setState({
        activeThreadId: "thread-old",
        failure: unrelatedFailure,
        threads: { "thread-old": { ...thread, id: "thread-old" } },
        threadOrder: ["thread-old"],
      });
      const commands = new WorkbenchCommands(client({
        startPptProConversation: vi.fn(async () => {
          throw structuredFailure("ppt_pro_start_failed");
        }),
      }), store);

      await expect(commands.startPptProConversation({ intake: pptProRequest }))
        .rejects.toMatchObject({ code: "ppt_pro_start_failed" });
      expect(store.getState()).toMatchObject({
        activeThreadId: "thread-old",
        threadOrder: ["thread-old"],
      });
      expect(store.getState().failure).toBe(unrelatedFailure);
      expect(Object.keys(store.getState().threads)).toEqual(["thread-old"]);
      expect(store.getState().placements).toEqual({});
    }
  });

  it.each([
    ["template import", (commands: WorkbenchCommands) => commands.importPptProTemplate({
      fileId: `file-${"a".repeat(64)}`,
      displayName: "测试模板",
    })],
    [
      "template removal",
      (commands: WorkbenchCommands) => commands.removePptProTemplate("personal-1"),
    ],
  ] as const)("does not publish PPT Pro %s failures globally", async (_name, invoke) => {
    const operationFailure = structuredFailure("ppt_pro_operation_failed");
    for (const unrelatedFailure of [null, structuredFailure("unrelated_failure")]) {
      const store = createWorkbenchStore();
      store.setState({ failure: unrelatedFailure });
      const commands = new WorkbenchCommands(client({
        importPptProTemplate: vi.fn(async () => { throw operationFailure; }),
        removePptProTemplate: vi.fn(async () => { throw operationFailure; }),
      }), store);

      await expect(invoke(commands)).rejects.toBe(operationFailure);
      expect(store.getState().failure).toBe(unrelatedFailure);
    }
  });
});
function historicalThread(): ThreadResource {
  return {
    ...thread,
    id: "source",
    turns: [1, 2, 3].map((index) => ({
      id: `turn-${index}`,
      state: "completed" as const,
      items: [
        {
          id: `user-${index}`,
          kind: "userMessage" as const,
          state: "completed" as const,
          text: `prompt ${index}`,
        },
        {
          id: `agent-${index}`,
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: `answer ${index}`,
        },
      ],
    })),
  };
}

function turnStart(threadId: string) {
  return {
    clientRequestId: "request-1",
    threadId,
    turnId: "new-turn",
    presentation: { visibleSkills: [], selectedSkills: [] },
  };
}

function providerCatalog(prefix: string) {
  return {
    defaultModel: `${prefix}/${prefix}-model`,
    modelProviders: [{
      id: prefix,
      displayName: prefix,
      selectable: true,
      credentialStatus: "verified" as const,
      models: [{ id: `${prefix}/${prefix}-model`, displayName: `${prefix} Model`, reserved: false }],
    }],
    searchServices: [],
  };
}

function settingsResource(
  revision: number,
  theme: "catalyst" | "catalyst-dark",
) {
  return {
    revision,
    appearance: { theme, language: "zh-CN" as const },
    privacy: { showReasoning: true },
    permissions: {
      approvalPolicy: "onRequest" as const,
      sandbox: "workspaceWrite" as const,
    },
  };
}

function settingsRequest(
  current: ReturnType<typeof settingsResource>,
  theme: "catalyst" | "catalyst-dark",
) {
  return {
    expectedRevision: current.revision,
    appearance: { ...current.appearance, theme },
    privacy: current.privacy,
    permissions: current.permissions,
    confirmDangerousAccess: false,
  };
}

function activeAccount(id: string): AccountSnapshot {
  return {
    authenticated: true,
    access: "active",
    user: { id, email: `${id}@example.com`, name: id, role: "user" },
    capabilities: [],
  };
}

function threadHistoryPage(thread: ThreadResource) {
  return {
    representation: "history.v1" as const,
    thread,
    nextCursor: null,
    activeTurnId: thread.turns.find((turn) => turn.state === "inProgress")?.id ?? null,
  };
}

function automationDefinition(): AutomationDefinition {
  return {
    id: `automation_${"a".repeat(32)}`,
    revision: 1,
    paused: false,
    nextRunAtMs: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    draft: {
      name: "Existing automation",
      workspace: "D:/work/alpha",
      prompt: "Summarize",
      model: { providerId: "deepseek", modelId: "deepseek-v4-pro" },
      permissionProfileId: "workspace-write",
      privateSkills: [],
      timeoutSeconds: 600,
      overlapPolicy: "skip",
      maxConcurrency: 1,
      failurePolicy: { kind: "stop" },
      schedule: {
        kind: "cron",
        expression: "0 8 * * *",
        timezone: "Asia/Shanghai",
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}
