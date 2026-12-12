import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  ProductSnapshot,
  PlacementResource,
  ThreadResource,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import type { CommandContext } from "./command-context";
import { RuntimeCommands } from "./RuntimeCommands";
import { IntegrationCommands } from "./IntegrationCommands";
import { WorkspaceCommands } from "./WorkspaceCommands";
import { buildConversationNavigation } from "../../features/workspace/conversation-navigation";

const activeAccount: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
};

function dependencies() {
  return {
    automation: {
      invalidate: vi.fn(),
      refreshAutomations: vi.fn(async () => []),
    },
    integration: {
      refreshIntegrations: vi.fn(async () => undefined),
      acceptCatalogRead: vi.fn(() => true),
      acceptMcpRead: vi.fn(() => true),
      acceptThreadPluginRead: vi.fn(() => true),
      acceptThreadSkillRead: vi.fn(() => true),
      beginCatalogRead: vi.fn(() => ({
        authorityVersion: 0,
        generation: 0,
      })),
      beginMcpRead: vi.fn(() => ({
        authorityVersion: 0,
        generation: 0,
      })),
      beginThreadPluginRead: vi.fn(() => ({
        authorityVersion: 0,
        generation: 0,
      })),
      beginThreadSkillRead: vi.fn(() => ({
        authorityVersion: 0,
        generation: 0,
      })),
      invalidateRequests: vi.fn(),
      invalidateEpoch: vi.fn(),
      replaceHydrationFailure: vi.fn(),
    },
    meeting: {
      acceptUpdated: vi.fn(async () => undefined),
      hardReset: vi.fn(),
      invalidate: vi.fn(),
    },
    researchRepository: {
      hardReset: vi.fn(),
      invalidate: vi.fn(),
    },
    selectedChannel: {
      hardReset: vi.fn(),
      softInvalidate: vi.fn(),
    },
    settings: {
      applyAppearanceForAuthority: vi.fn(async (
        _owner: object,
        _appearance: unknown,
        canApply: () => boolean,
      ) => canApply()),
      beginAppearanceAuthority: vi.fn(() => ({})),
      invalidate: vi.fn(),
      refreshCatalog: vi.fn(async () => undefined),
    },
    threads: {
      clearCompletedInteractions: vi.fn(),
      invalidateAllHydrations: vi.fn(),
      invalidateArchivedHydration: vi.fn(),
    },
    transferStation: {
      hardReset: vi.fn(),
      invalidate: vi.fn(),
      load: vi.fn(async () => undefined),
    },
    workspace: {
      hydrateWorkspace: vi.fn(async () => undefined),
      requestCachedFileRefresh: vi.fn(),
      invalidateAuthority: vi.fn(),
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function displayHydrationFixture() {
  const store = createWorkbenchStore();
  const account = { ...activeAccount, accountId: "account-a", accountEpoch: 1 };
  store.setState({ account, serviceInstanceId: "service-1", rootState: "ready" });
  const catalog = deferred<Awaited<ReturnType<LocalApiClient["readIntegrationCatalog"]>>>();
  const mcp = deferred<Awaited<ReturnType<LocalApiClient["readIntegrationMcp"]>>>();
  const usage = deferred<Awaited<ReturnType<LocalApiClient["readAccountUsage"]>>>();
  const client = {
    bootstrap: vi.fn(async () => ({ serviceInstanceId: "service-1" })),
    snapshot: vi.fn(async () => ({ revision: 2, state: "ready", account })),
    listCapabilities: vi.fn(async () => ({ data: [] })),
    listThreads: vi.fn(async () => ({ representation: "summary.v1", data: [], nextCursor: null })),
    listThreadMetadata: vi.fn(async () => ({ data: [] })),
    listInteractions: vi.fn(async () => ({ data: [] })),
    readAutoCompactSettings: vi.fn(async () => ({ enabled: true, scope: "total" })),
    readSettings: vi.fn(async () => ({
      revision: 1,
      appearance: { theme: "catalyst", language: "zh-CN" },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
    })),
    readIntegrationCatalog: vi.fn(() => catalog.promise),
    readIntegrationMcp: vi.fn(() => mcp.promise),
    readAccountUsage: vi.fn(() => usage.promise),
    readMeetingTranscription: vi.fn(async () => store.getState().meetingTranscription),
  } as unknown as LocalApiClient;
  const context: CommandContext = {
    client, store, requestId: (prefix) => `${prefix}-request`,
    mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"],
  };
  const deps = dependencies();
  const integration = new IntegrationCommands(context);
  const runtime = new RuntimeCommands(context, { ...deps, integration });
  const integrationsRefresh = vi.spyOn(integration, "refreshIntegrations");
  const usageRefresh = vi.spyOn(runtime, "refreshAccountUsage");
  const settleDisplay = () => Promise.allSettled([
    integrationsRefresh.mock.results[0].value,
    usageRefresh.mock.results[0].value,
  ]);
  return { runtime, store, client, deps, catalog, mcp, usage, settleDisplay };
}

describe("RuntimeCommands", () => {
  it.each(["refresh", "resync"])("marks cached roots for refresh only after successful %s", async (mode) => {
    const { client, store } = displayHydrationFixture();
    client.listProjects = vi.fn(async () => ({ data: [] }));
    const context: CommandContext = { client, store, requestId: (prefix) => prefix, mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"] };
    const workspace = new WorkspaceCommands(context, { archiveThread: vi.fn() });
    const runtime = new RuntimeCommands(context, { ...dependencies(), workspace });
    store.setState({ fileRefreshVersionsByRoot: { "thread:old": 2 }, filePagesByRoot: { "thread:cached": {} } });
    if (mode === "resync") await runtime.hydrateAuthoritativeThrough(8);
    else await runtime.hydrate();
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "thread:old": 3, "thread:cached": 1 });
    vi.mocked(client.snapshot).mockRejectedValueOnce(new Error("offline"));
    await expect(runtime.hydrate()).rejects.toThrow("offline");
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "thread:old": 3, "thread:cached": 1 });
  });

  it.each(["success", "failure"])(
    "keeps project placement during authoritative resync with a delayed %s read", async (outcome) => {
      const { client, store } = displayHydrationFixture();
      const thread: ThreadResource = {
        id: "project-thread", name: null, preview: "Project task", ephemeral: false,
        modelProvider: "catalyst", cwd: "/workspace", turns: [],
      };
      const placement: PlacementResource = {
        threadId: thread.id, revision: 2, updatedAt: 2,
        target: { type: "task", projectId: "project-1", taskId: "group-1" },
      };
      const pendingPlacement = deferred<PlacementResource>();
      client.listThreads = vi.fn(async () => ({
        representation: "summary.v1" as const, data: [thread], nextCursor: null,
      }));
      client.listProjects = vi.fn(async () => ({ data: [] }));
      client.readPlacement = vi.fn(() => pendingPlacement.promise);
      const context: CommandContext = {
        client, store, requestId: (prefix) => `${prefix}-request`,
        mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"],
      };
      const workspace = new WorkspaceCommands(context, { archiveThread: vi.fn() });
      const runtime = new RuntimeCommands(context, { ...dependencies(), workspace });
      store.setState({ threads: { [thread.id]: thread }, threadOrder: [thread.id],
        placements: { [thread.id]: placement }, resyncRequired: true });

      await runtime.hydrateAuthoritativeThrough(9);
      expect(client.readPlacement).toHaveBeenCalledWith(thread.id);
      expect(store.getState().placements[thread.id]).toBe(placement);
      expect(buildConversationNavigation(store.getState()).tasks.all).toEqual([]);

      const refreshed = { ...placement, revision: 3, updatedAt: 3 };
      if (outcome === "success") pendingPlacement.resolve(refreshed);
      else pendingPlacement.reject(new Error("placement temporarily unavailable"));
      await pendingPlacement.promise.catch(() => undefined);
      await Promise.resolve();
      expect(store.getState().placements[thread.id]).toBe(
        outcome === "success" ? refreshed : placement,
      );
      expect(buildConversationNavigation(store.getState()).tasks.all).toEqual([]);
    },
  );

  it.each(["refresh", "resync", "account-change", "service-change"])(
    "preserves a concurrently opened background PPT only within the same authority during %s", async (mode) => {
      const { client, store } = displayHydrationFixture();
      const metadata = deferred<Awaited<ReturnType<LocalApiClient["listThreadMetadata"]>>>();
      const stale: ThreadResource = {
        id: "stale-thread", name: null, preview: "Old task", ephemeral: false,
        modelProvider: "catalyst", cwd: "/workspace", turns: [],
      };
      const ppt: ThreadResource = { ...stale, id: "new-ppt", threadSource: "catalyst:ppt-pro" };
      const listed: ThreadResource = { ...stale, id: "listed-thread" };
      store.setState({ threads: { [stale.id]: stale }, threadOrder: [stale.id] });
      // The list omits an old removed thread and was captured before the PPT opened.
      client.listThreads = vi.fn(async () => ({
        representation: "summary.v1" as const, data: [listed], nextCursor: null,
      }));
      client.listThreadMetadata = vi.fn(() => metadata.promise);
      if (mode === "service-change") {
        vi.mocked(client.bootstrap).mockResolvedValue({
          apiVersion: "v1", privateProtocolVersion: 36, state: "ready", serviceInstanceId: "service-2",
        });
      } else if (mode === "account-change") {
        vi.mocked(client.snapshot).mockResolvedValue({
          revision: 3, state: "ready", account: { ...store.getState().account, accountId: "account-b", accountEpoch: 2 },
          runtime: { connected: true, privateProtocolVersion: 36 },
        });
      }
      const runtime = new RuntimeCommands({ client, store,
        requestId: (prefix) => `${prefix}-request`,
        mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"],
      }, dependencies());
      const hydration = mode === "resync"
        ? runtime.hydrateAuthoritativeThrough(9) : runtime.hydrate();
      await vi.waitFor(() => expect(client.listThreadMetadata).toHaveBeenCalledOnce());
      // openThread publishes a verified history page before navigation activates it.
      store.setState((state) => ({ threads: { ...state.threads, [ppt.id]: ppt },
        threadOrder: [ppt.id, ...state.threadOrder] }));
      metadata.resolve({ data: [] });
      await hydration;

      expect(store.getState().threads[stale.id]).toBeUndefined();
      expect(store.getState().activeThreadId).toBeNull();
      const sameAuthority = mode === "refresh" || mode === "resync";
      expect(store.getState().threadOrder).toEqual(sameAuthority ? [ppt.id, listed.id] : [listed.id]);
      expect(buildConversationNavigation(store.getState()).pptPro.all).toEqual(
        sameAuthority ? [ppt.id] : [],
      );
    },
  );

  it.each(["startup", "resync"])(
    "finishes %s while display catalogs and usage are slow and confines their failures", async (mode) => {
      const { runtime, store, catalog, mcp, usage, settleDisplay } = displayHydrationFixture();
      if (mode === "resync") await runtime.hydrateAuthoritativeThrough(9);
      else await runtime.hydrate();

      expect(store.getState().rootState).toBe("ready");
      expect(store.getState().resyncRequired).toBe(false);
      if (mode === "resync") expect(store.getState().lastSequence).toBe(9);
      expect(store.getState().integration.refreshing).toBe(true);
      expect(store.getState().integration.catalog).toBeNull();
      expect(store.getState().accountUsage).toBeNull();

      catalog.reject(new Error("catalog offline"));
      usage.reject(new Error("usage offline"));
      await vi.waitFor(() => {
        expect(store.getState().integration.failure).not.toBeNull();
        expect(store.getState().accountUsage?.points.status).toBe("unavailable");
      });
      expect(store.getState().rootState).toBe("ready");
      expect(store.getState().failure).toBeNull();
      // The independent MCP result remains usable even though the catalog failed.
      const inventory = { servers: [], stdioRecipes: [] };
      mcp.resolve(inventory);
      await settleDisplay();
      expect(store.getState().integration.refreshing).toBe(false);
      expect(store.getState().integration.mcp).toEqual(inventory);
      expect(store.getState().integration.failure).not.toBeNull();
    },
  );

  it.each(["account", "service", "disconnect"])(
    "discards late display results after %s authority changes", async (change) => {
      const { runtime, store, catalog, mcp, usage, settleDisplay } = displayHydrationFixture();
      await runtime.hydrate();
      if (change === "account") {
        store.setState({ account: { ...activeAccount, accountId: "account-b", accountEpoch: 2 } });
      } else if (change === "service") {
        store.setState({ serviceInstanceId: "service-2" });
      } else {
        runtime.invalidateHydration();
      }
      catalog.resolve({ skills: [], plugins: [] });
      mcp.resolve({ servers: [], stdioRecipes: [] });
      usage.resolve({
        rateLimits: { status: "unavailable" },
        tokenUsage: { status: "unavailable" },
        points: { status: "unavailable" },
      });
      await settleDisplay();
      expect(store.getState().integration.catalog).toBeNull();
      expect(store.getState().integration.mcp).toBeNull();
      expect(store.getState().accountUsage).toBeNull();
      expect(store.getState().integration.failure).toBeNull();
      expect(store.getState().rootState).toBe("ready");
    },
  );

  it.each(["refresh", "resync", "account-change", "service-change"])(
    "preserves sidebar origins only within the same authority during %s", async (mode) => {
      const sources = ["catalyst:quickstart:industry-report", "catalyst:ppt-pro", "catalyst:meeting:meeting-summary"];
      const loaded: ThreadResource[] = sources.map((threadSource, index) => ({
        id: `thread-${index}`, name: null, preview: "before", ephemeral: false,
        modelProvider: "catalyst", cwd: "/workspace", threadSource,
        turns: [{ id: "turn-old", state: "completed", items: [] }],
      }));
      const store = createWorkbenchStore();
      store.setState({
        account: { ...activeAccount, accountEpoch: 1 },
        rootState: "ready", serviceInstanceId: "service-1",
        threads: Object.fromEntries(loaded.map((thread) => [thread.id, thread])),
        threadOrder: loaded.map((thread) => thread.id),
      });
      const api = {
        bootstrap: vi.fn(async () => ({ apiVersion: "v1", privateProtocolVersion: 36,
          serviceInstanceId: mode === "service-change" ? "service-2" : "service-1", state: "degraded" })),
        snapshot: vi.fn(async () => ({ revision: 2, state: "degraded",
          account: { ...activeAccount, accountEpoch: mode === "account-change" ? 2 : 1 },
          runtime: { connected: false, privateProtocolVersion: 36 } })),
        listThreads: vi.fn(async ({ archived }: { archived: boolean }) => ({
          representation: "summary.v1", nextCursor: null,
          data: archived ? [] : loaded.map(({ turns: _turns, ...thread }) => ({ ...thread, threadSource: undefined })),
        })),
        listThreadMetadata: vi.fn(async () => ({ data: [] })),
      } as unknown as LocalApiClient;
      const runtime = new RuntimeCommands({ client: api, store,
        mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"],
        requestId: (prefix) => `${prefix}-request`,
      }, dependencies());
      if (mode === "resync") await runtime.hydrateAuthoritativeThrough(4);
      else await runtime.hydrate();
      const state = store.getState();
      const navigation = buildConversationNavigation(state);
      if (mode.endsWith("change")) {
        expect(navigation.tasks.all).toEqual(loaded.map((thread) => thread.id));
        expect(navigation.quickstart.all).toEqual([]);
        expect(navigation.pptPro.all).toEqual([]);
        expect(navigation.meeting.all).toEqual([]);
      } else {
        expect(navigation.tasks.all).toEqual([]);
        expect(navigation.quickstart.all).toEqual(["thread-0"]);
        expect(navigation.pptPro.all).toEqual(["thread-1"]);
        expect(navigation.meeting.all).toEqual(["thread-2"]);
      }
      expect(state.threads["thread-0"].turns).toHaveLength(mode === "refresh" ? 1 : 0);
    },
  );

  it("invalidates complete mutation authority when a snapshot alone switches A to B", async () => {
    const store = createWorkbenchStore();
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        accountEpoch: 1,
        authoritySource: "live",
        accountId: "account-a",
        capabilities: [],
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
      legacyHistoryNotice: true,
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-1",
        state: "degraded" as const,
      })),
      snapshot: vi.fn(async () => ({
        revision: 2,
        state: "degraded" as const,
        account: {
          authenticated: true,
          access: "active" as const,
          accountEpoch: 2,
          authoritySource: "live" as const,
          accountId: "account-b",
          capabilities: [],
        },
        runtime: { connected: false, privateProtocolVersion: 36 },
      })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [], nextCursor: null,
      })),
    } as unknown as LocalApiClient;
    const mutations = {
      invalidateAuthority: vi.fn(),
    } as unknown as CommandContext["mutations"];
    const deps = dependencies();
    const runtime = new RuntimeCommands({
      client: api,
      mutations,
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, deps);

    await runtime.hydrate();

    expect(mutations.invalidateAuthority).toHaveBeenCalledOnce();
    expect(deps.selectedChannel.hardReset).toHaveBeenCalledOnce();
    expect(store.getState().account.accountId).toBe("account-b");
    expect(store.getState().account.accountEpoch).toBe(2);
    expect(store.getState().legacyHistoryNotice).toBe(true);
  });

  it("does not let an older same-service snapshot replace a newer account epoch", async () => {
    const store = createWorkbenchStore();
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "account-b",
        capabilities: [],
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-1",
        state: "ready" as const,
      })),
      snapshot: vi.fn(async () => ({
        revision: 1,
        state: "ready" as const,
        account: {
          authenticated: true,
          access: "active" as const,
          accountEpoch: 1,
          authoritySource: "live" as const,
          accountId: "account-a",
          capabilities: [],
        },
        runtime: { connected: true, privateProtocolVersion: 36 },
      })),
    } as unknown as LocalApiClient;
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, dependencies());

    await expect(runtime.hydrate()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    expect(store.getState().account.accountId).toBe("account-b");
    expect(store.getState().account.accountEpoch).toBe(2);
  });

  it("invalidates a deferred hydrate without committing its old service epoch", async () => {
    let resolveSnapshot!: (snapshot: ProductSnapshot) => void;
    const snapshot = new Promise<ProductSnapshot>((resolve) => {
      resolveSnapshot = resolve;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-2",
        state: "ready" as const,
      })),
      snapshot: vi.fn(() => snapshot),
    } as unknown as LocalApiClient;
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, dependencies());

    const hydration = runtime.hydrate();
    expect(runtime.invalidateHydration()).toBe(true);
    resolveSnapshot({
      revision: 2,
      state: "ready",
      account: activeAccount,
      runtime: {
        connected: true,
        privateProtocolVersion: 36,
      },
    });
    await hydration;

    expect(store.getState().serviceInstanceId).toBe("service-1");
  });

  it("keeps the established UI visible while a refresh is pending", async () => {
    const bootstrap = new Promise<never>(() => undefined);
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "",
        modelProviders: [],
        searchServices: [],
      },
    });
    const api = {
      bootstrap: vi.fn(() => bootstrap),
      snapshot: vi.fn(() => bootstrap),
    } as unknown as LocalApiClient;
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, dependencies());

    void runtime.hydrate();

    expect(store.getState().rootState).toBe("ready");
    expect(store.getState().catalogStatus).toBe("ready");
    expect(store.getState().providerCatalog).not.toBeNull();
  });

  it("does not publish a late failure from an older service hydration", async () => {
    let rejectOldSnapshot!: (error: unknown) => void;
    const oldSnapshot = new Promise<ProductSnapshot>((_resolve, reject) => {
      rejectOldSnapshot = reject;
    });
    const signedOutAccount: AccountSnapshot = {
      authenticated: false,
      access: "signedOut",
      capabilities: [],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const api = {
      bootstrap: vi.fn()
        .mockResolvedValueOnce({
          apiVersion: "v1" as const,
          privateProtocolVersion: 36,
          serviceInstanceId: "service-old",
          state: "ready" as const,
        })
        .mockResolvedValueOnce({
          apiVersion: "v1" as const,
          privateProtocolVersion: 36,
          serviceInstanceId: "service-new",
          state: "signedOut" as const,
        }),
      snapshot: vi.fn()
        .mockReturnValueOnce(oldSnapshot)
        .mockResolvedValueOnce({
          revision: 3,
          state: "signedOut" as const,
          account: signedOutAccount,
          runtime: { connected: false, privateProtocolVersion: 36 },
        }),
    } as unknown as LocalApiClient;
    const runtime = new RuntimeCommands({
      client: api,
      mutations: { invalidateAuthority: vi.fn() } as unknown as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, dependencies());

    const staleHydration = runtime.hydrate();
    store.setState({ legacyHistoryNotice: true });
    await runtime.hydrate();
    expect(store.getState()).toMatchObject({
      rootState: "signedOut",
      serviceInstanceId: "service-new",
      failure: null,
      legacyHistoryNotice: true,
    });

    rejectOldSnapshot(new Error("old service failed after replacement"));
    await expect(staleHydration).resolves.toBeUndefined();

    expect(store.getState()).toMatchObject({
      rootState: "signedOut",
      serviceInstanceId: "service-new",
      failure: null,
    });
  });

  it("replaces authoritative Turns before advancing the event cursor", async () => {
    const oldThread: ThreadResource = {
      id: "thread-1",
      name: null,
      preview: "old",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [{ id: "turn-old", state: "completed", items: [] }],
    };
    const authoritativeThread: ThreadResource = {
      ...oldThread,
      preview: "authoritative",
      turns: [{ id: "turn-new", state: "completed", items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 4,
      resyncRequired: true,
      threads: { [oldThread.id]: oldThread },
      threadOrder: [oldThread.id],
      activeThreadId: oldThread.id,
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-1",
        state: "ready" as const,
      })),
      snapshot: vi.fn(async () => ({
        revision: 2,
        state: "ready" as const,
        account: activeAccount,
        runtime: { connected: true, privateProtocolVersion: 36 },
      })),
      listCapabilities: vi.fn(async () => ({ data: [] })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const,
        data: [authoritativeThread],
        nextCursor: null,
      })),
      readThreadHistory: vi.fn(async () => ({
        representation: "history.v1" as const,
        thread: authoritativeThread,
        nextCursor: null,
        activeTurnId: null,
      })),
      listThreadMetadata: vi.fn(async () => ({
        data: [{ threadId: authoritativeThread.id, pinned: false }],
      })),
      readAutoCompactSettings: vi.fn(async () => ({
        enabled: true,
        scope: "total" as const,
      })),
      readAccountUsage: vi.fn(async () => ({
        rateLimits: { status: "unavailable" as const },
        tokenUsage: { status: "unavailable" as const },
      })),
      listInteractions: vi.fn(async () => ({ data: [] })),
      readSettings: vi.fn(async () => ({
        revision: 1,
        appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
        privacy: { showReasoning: true },
        permissions: {
          approvalPolicy: "onRequest" as const,
          sandbox: "workspaceWrite" as const,
        },
      })),
      readIntegrationCatalog: vi.fn(async () => ({ skills: [], plugins: [] })),
      readIntegrationMcp: vi.fn(async () => ({ servers: [], stdioRecipes: [] })),
      readThreadSkillDefaults: vi.fn(async () => null),
      readThreadPluginGrants: vi.fn(async () => null),
      readMeetingTranscription: vi.fn(async () => ({
        sessionId: null,
        source: null,
        state: "idle" as const,
        elapsedMs: 0,
        segments: [],
        transcriptPath: null,
        errorCode: null,
      })),
    } as unknown as LocalApiClient;
    let finishProjectionRecovery!: () => void;
    const projectionRecovery = new Promise<undefined>((resolve) => {
      finishProjectionRecovery = () => resolve(undefined);
    });
    const deps = dependencies();
    deps.workspace.hydrateWorkspace.mockReturnValue(projectionRecovery);
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, deps);

    const hydration = runtime.hydrateAuthoritativeThrough(5);
    await vi.waitFor(() => {
      expect(store.getState().threads[oldThread.id].turns).toEqual(
        authoritativeThread.turns,
      );
    });
    expect(store.getState().lastSequence).toBe(4);

    finishProjectionRecovery();
    await hydration;

    expect(store.getState().threads[oldThread.id].turns).toEqual(
      authoritativeThread.turns,
    );
    expect(store.getState().lastSequence).toBe(5);
    expect(store.getState().resyncRequired).toBe(false);
    expect(deps.selectedChannel.hardReset).not.toHaveBeenCalled();
    expect(deps.researchRepository.hardReset).toHaveBeenCalledOnce();
    expect(deps.transferStation.hardReset).toHaveBeenCalledOnce();
    expect(deps.transferStation.load).toHaveBeenCalledOnce();
    expect(deps.meeting.hardReset).toHaveBeenCalledOnce();
    expect(deps.meeting.acceptUpdated).toHaveBeenCalledOnce();
  });

  it("keeps a running meeting job's Thread across an authoritative replacement", async () => {
    const activeThread: ThreadResource = {
      id: "thread-1",
      name: null,
      preview: "chat",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [{ id: "turn-chat", state: "completed", items: [] }],
    };
    // The meeting job streams into a Thread the workbench never makes active, and Local Backend does
    // not list it. A replacing hydrate keeps turns only for the active Thread, so without the
    // targeted read the meeting timeline renders empty until the next increment rebuilds it.
    const meetingThread: ThreadResource = {
      ...activeThread,
      id: "meeting-thread",
      preview: "meeting job",
      turns: [{ id: "turn-meeting", state: "inProgress", items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 4,
      threads: {
        [activeThread.id]: { ...activeThread, turns: [] },
        [meetingThread.id]: { ...meetingThread, turns: [] },
      },
      threadOrder: [activeThread.id],
      activeThreadId: activeThread.id,
      meeting: {
        ...store.getState().meeting,
        selectedId: "meeting-1",
        // Only the job identity this hydrate consults; the rest of the detail is irrelevant here.
        selected: {
          meetingId: "meeting-1",
          activeJob: {
            jobId: "job-1",
            state: "running",
            threadId: meetingThread.id,
            turnIds: [meetingThread.turns[0].id],
          },
        } as unknown as NonNullable<ReturnType<typeof store.getState>["meeting"]["selected"]>,
      },
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-1",
        state: "ready" as const,
      })),
      snapshot: vi.fn(async () => ({
        revision: 2,
        state: "ready" as const,
        account: activeAccount,
        runtime: { connected: true, privateProtocolVersion: 36 },
      })),
      listCapabilities: vi.fn(async () => ({ data: [] })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const,
        data: [activeThread],
        nextCursor: null,
      })),
      readThreadHistory: vi.fn(async (threadId: string) => ({
        representation: "history.v1" as const,
        thread: threadId === meetingThread.id ? meetingThread : activeThread,
        nextCursor: null,
        activeTurnId: null,
      })),
      listThreadMetadata: vi.fn(async () => ({
        data: [{ threadId: activeThread.id, pinned: false }],
      })),
      readAutoCompactSettings: vi.fn(async () => ({
        enabled: true,
        scope: "total" as const,
      })),
      readAccountUsage: vi.fn(async () => ({
        rateLimits: { status: "unavailable" as const },
        tokenUsage: { status: "unavailable" as const },
      })),
      listInteractions: vi.fn(async () => ({ data: [] })),
      readSettings: vi.fn(async () => ({
        revision: 1,
        appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
        privacy: { showReasoning: true },
        permissions: {
          approvalPolicy: "onRequest" as const,
          sandbox: "workspaceWrite" as const,
        },
      })),
      readIntegrationCatalog: vi.fn(async () => ({ skills: [], plugins: [] })),
      readIntegrationMcp: vi.fn(async () => ({ servers: [], stdioRecipes: [] })),
      readThreadSkillDefaults: vi.fn(async () => null),
      readThreadPluginGrants: vi.fn(async () => null),
      readMeetingTranscription: vi.fn(async () => ({
        sessionId: null,
        source: null,
        state: "idle" as const,
        elapsedMs: 0,
        segments: [],
        transcriptPath: null,
        errorCode: null,
      })),
    } as unknown as LocalApiClient;
    const deps = dependencies();
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, deps);

    await runtime.hydrateAuthoritativeThrough(5);

    expect(store.getState().threads[meetingThread.id]?.turns).toEqual(
      meetingThread.turns,
    );
    expect(api.readThreadHistory).toHaveBeenCalledWith(meetingThread.id);
  });

  it("resets optional projections during degraded authoritative replacement", async () => {
    const oldThread: ThreadResource = {
      id: "thread-1",
      name: null,
      preview: "old",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [{ id: "turn-old", state: "completed", items: [] }],
    };
    const authoritativeThread: ThreadResource = {
      ...oldThread,
      turns: [{ id: "turn-new", state: "completed", items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 8,
      threads: { [oldThread.id]: oldThread },
      threadOrder: [oldThread.id],
      activeThreadId: oldThread.id,
    });
    const api = {
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1" as const,
        privateProtocolVersion: 36,
        serviceInstanceId: "service-1",
        state: "degraded" as const,
      })),
      snapshot: vi.fn(async () => ({
        revision: 2,
        state: "degraded" as const,
        account: activeAccount,
        runtime: { connected: false, privateProtocolVersion: 36 },
      })),
      listThreads: vi.fn(async ({ archived }: { archived: boolean }) => ({
        representation: "summary.v1" as const,
        data: archived ? [] : [authoritativeThread],
        nextCursor: null,
      })),
      readThreadHistory: vi.fn(async () => ({
        representation: "history.v1" as const,
        thread: authoritativeThread,
        nextCursor: null,
        activeTurnId: null,
      })),
      listThreadMetadata: vi.fn(async () => ({
        data: [{ threadId: authoritativeThread.id, pinned: false }],
      })),
    } as unknown as LocalApiClient;
    const deps = dependencies();
    const runtime = new RuntimeCommands({
      client: api,
      mutations: {} as CommandContext["mutations"],
      requestId: (prefix) => `${prefix}-request`,
      store,
    }, deps);

    await runtime.hydrateAuthoritativeThrough(9);

    expect(store.getState().threads[oldThread.id].turns).toEqual(
      authoritativeThread.turns,
    );
    expect(store.getState().lastSequence).toBe(9);
    expect(deps.selectedChannel.hardReset).not.toHaveBeenCalled();
    expect(deps.researchRepository.hardReset).toHaveBeenCalledOnce();
    expect(deps.transferStation.hardReset).toHaveBeenCalledOnce();
    expect(deps.transferStation.load).not.toHaveBeenCalled();
    expect(deps.meeting.hardReset).toHaveBeenCalledOnce();
    expect(deps.meeting.acceptUpdated).not.toHaveBeenCalled();
    expect(deps.automation.refreshAutomations).not.toHaveBeenCalled();
    expect(deps.workspace.hydrateWorkspace).not.toHaveBeenCalled();
  });
});
