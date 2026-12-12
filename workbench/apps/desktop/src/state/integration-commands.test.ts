import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  IntegrationCatalogResource,
  IntegrationMcpResource,
  ProductSnapshot,
  ThreadPluginGrantsResource,
  ThreadResource,
  ThreadSkillDefaultsResource,
} from "../local-backend/contracts";
import { type LocalApiClient, LocalApiError } from "../local-backend/local-api-client";
import { WorkbenchCommands } from "./commands";
import { IntegrationCommands } from "./commands/IntegrationCommands";
import { MutationCoordinator } from "./commands/mutation-coordinator";
import { createWorkbenchStore } from "./workbench-store";

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  accountEpoch: 1,
  authoritySource: "live",
  user: { id: "user-1", email: "user@example.com", name: "User", role: "user" },
  capabilities: [],
};

const activeSnapshot: ProductSnapshot = {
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
  cwd: "D:/work",
  turns: [],
};

const oldCatalog = { skills: [], plugins: [{
  id: "old", version: null, availableVersion: "1.0.0", updateAvailable: false,
  displayName: "Old", description: null, trust: "reviewed", installed: false,
  enabled: false, permissions: [], capabilityRoots: [],
}] } satisfies IntegrationCatalogResource;
const newCatalog = { skills: [], plugins: [{
  ...oldCatalog.plugins[0], id: "new", displayName: "New",
}] } satisfies IntegrationCatalogResource;
const oldMcp = { servers: [], stdioRecipes: [] } satisfies IntegrationMcpResource;
const newMcp = { servers: [{
  name: "docs",
  enabled: true,
  required: false,
  transport: null,
  serverName: "docs-server",
  serverVersion: "1.0.0",
  authStatus: null,
  toolNames: ["search"],
  resourceCount: 0,
  resourceTemplateCount: 0,
}], stdioRecipes: [] } satisfies IntegrationMcpResource;
const defaults = {
  threadId: "thread-1", revision: 4,
  skills: [{ id: "market-report", version: "1.0.0" }],
} satisfies ThreadSkillDefaultsResource;
const grants = {
  threadId: "thread-1", revision: 7,
  grants: [{
    pluginId: "drive", version: "1.2.3", capabilityRootId: "drive.read",
    scope: "threadDefault",
  }],
} satisfies ThreadPluginGrantsResource;

function client(overrides: Record<string, unknown> = {}): LocalApiClient {
  return {
    bootstrap: vi.fn(async () => ({
      apiVersion: "v1", serviceInstanceId: "service-1", state: "ready",
      privateProtocolVersion: 36,
    })),
    snapshot: vi.fn(async () => activeSnapshot),
    listCapabilities: vi.fn(async () => ({ data: [] })),
    readAutoCompactSettings: vi.fn(async () => ({ enabled: true, scope: "total" })),
    readAccountUsage: vi.fn(async () => ({
      rateLimits: { status: "unavailable" }, tokenUsage: { status: "unavailable" },
    })),
    readSettings: vi.fn(async () => ({
      revision: 1,
      appearance: { theme: "catalyst", language: "zh-CN" },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
    })),
    listProviders: vi.fn(async () => ({
      defaultModel: "catalyst/default",
      modelProviders: [],
      searchServices: [],
    })),
    listCredentials: vi.fn(async () => ({ data: [] })),
    listThreads: vi.fn(async () => ({
      representation: "summary.v1" as const, data: [thread], nextCursor: null,
    })),
    listThreadMetadata: vi.fn(async () => ({ data: [{ threadId: "thread-1", pinned: false }] })),
    listInteractions: vi.fn(async () => ({ data: [] })),
    listProjects: vi.fn(async () => ({ data: [] })),
    listTasks: vi.fn(async () => ({ data: [] })),
    readPlacement: vi.fn(async () => ({
      threadId: "thread-1", target: { type: "temporary" }, revision: 0, updatedAt: 0,
    })),
    readIntegrationCatalog: vi.fn(async () => newCatalog),
    readIntegrationMcp: vi.fn(async () => oldMcp),
    readThreadSkillDefaults: vi.fn(async () => defaults),
    readThreadPluginGrants: vi.fn(async () => grants),
    selectedChannel: {
      followedCompanies: {},
      rss: {},
      wechat: {},
    },
    researchRepository: { brokerReports: {} },
    createEventSocket: vi.fn(),
    ...overrides,
  } as unknown as LocalApiClient;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

describe("WorkbenchCommands integration state", () => {
  // Regression: same-authority events must not cancel successful catalog/MCP reads.
  // Owned store + deferred client responses prove projection ordering, not backend authority.
  it("keeps integration refreshes current across an ordinary same-authority event", async () => {
    const catalog = deferred<IntegrationCatalogResource>();
    const mcp = deferred<IntegrationMcpResource>();
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(() => catalog.promise),
      readIntegrationMcp: vi.fn(() => mcp.promise),
    }), store);

    const refresh = commands.refreshIntegrations();
    expect(store.getState().integration.refreshing).toBe(true);
    expect(commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "account.updated", payload: active,
    })).toBe("applied");

    catalog.resolve(newCatalog);
    mcp.resolve(newMcp);
    await refresh;
    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mcp).toEqual(newMcp);
    expect(store.getState().integration.refreshing).toBe(false);
    expect(store.getState().integration.failure).toBeNull();
  });

  it("serializes all MCP inventory mutations behind one authority lock", async () => {
    const pending = deferred<typeof newMcp>();
    const upsertMcpServer = vi.fn(() => pending.promise);
    const reloadMcpServers = vi.fn(async () => newMcp);
    const startMcpOauth = vi.fn(async () => ({ authorizationUrl: "https://auth.example.test" }));
    const { commands } = integrationCommands({
      reloadMcpServers,
      startMcpOauth,
      upsertMcpServer,
    });

    const first = commands.upsertMcpServer("docs", {
      enabled: true,
      required: false,
      transport: { type: "stdioRecipe", recipeId: "fetch-uvx", recipeVersion: "1" },
    });
    await expect(commands.reloadMcpServers()).rejects.toMatchObject({
      code: "integration_mutation_in_progress",
    });
    await expect(commands.startMcpOauth("other")).rejects.toMatchObject({
      code: "integration_mutation_in_progress",
    });
    expect(reloadMcpServers).not.toHaveBeenCalled();
    expect(startMcpOauth).not.toHaveBeenCalled();

    pending.resolve(newMcp);
    await first;
    await commands.reloadMcpServers();
    expect(reloadMcpServers).toHaveBeenCalledOnce();
  });

  it("releases the MCP authority lock when the account epoch changes", async () => {
    const oldPending = deferred<typeof oldMcp>();
    const newPending = deferred<typeof newMcp>();
    const upsertMcpServer = vi.fn()
      .mockImplementationOnce(() => oldPending.promise)
      .mockImplementationOnce(() => newPending.promise);
    const store = createWorkbenchStore();
    store.setState((s) => ({ account: active, serviceInstanceId: "service-1", integration: { ...s.integration, mcp: oldMcp } }));
    const commands = new WorkbenchCommands(client({ upsertMcpServer }), store, (prefix) => prefix);

    const oldMutation = commands.upsertMcpServer("docs", {
      enabled: true, required: false,
      transport: { type: "stdioRecipe", recipeId: "fetch-uvx", recipeVersion: "1" },
    });
    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "account.updated",
      payload: {
        ...active,
        accountEpoch: 2,
        user: { id: "user-2", email: "two@example.com", name: "Two", role: "user" },
      },
    });
    const newMutation = commands.upsertMcpServer("docs", {
      enabled: true, required: false,
      transport: { type: "stdioRecipe", recipeId: "filesystem-npx", recipeVersion: "1",
        project: { projectId: "project-1", relativePath: "." } },
    });
    expect(upsertMcpServer).toHaveBeenCalledTimes(2);

    oldPending.resolve(oldMcp);
    await oldMutation;
    newPending.resolve(newMcp);
    await newMutation;
    expect(store.getState().integration.mcp).toEqual(newMcp);
  });

  it("keeps same-instance authority visible and lets only the latest refresh commit", async () => {
    const firstCatalog = deferred<typeof oldCatalog>();
    const firstMcp = deferred<typeof oldMcp>();
    const readIntegrationCatalog = vi.fn()
      .mockImplementationOnce(() => firstCatalog.promise)
      .mockResolvedValueOnce(newCatalog);
    const readIntegrationMcp = vi.fn()
      .mockImplementationOnce(() => firstMcp.promise)
      .mockResolvedValueOnce(oldMcp);
    const { commands, store } = integrationCommands({
      readIntegrationCatalog,
      readIntegrationMcp,
    });

    const stale = commands.refreshIntegrations();
    await vi.waitFor(() => expect(readIntegrationCatalog).toHaveBeenCalledTimes(1));
    expect(store.getState().integration.catalog).toBe(oldCatalog);
    const latest = commands.refreshIntegrations();
    await latest;
    firstCatalog.resolve(oldCatalog);
    firstMcp.resolve(oldMcp);
    await stale;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.refreshing).toBe(false);
  });

  it("clears the old integration epoch before a restarted service finishes hydration", async () => {
    const nextCatalog = deferred<typeof newCatalog>();
    const nextMcp = deferred<typeof oldMcp>();
    const readIntegrationCatalog = vi.fn(() => nextCatalog.promise);
    const readIntegrationMcp = vi.fn(() => nextMcp.promise);
    const readThreadSkillDefaults = vi.fn(async () => defaults);
    const readThreadPluginGrants = vi.fn(async () => grants);
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-old",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp, threadSkillDefaults: { "thread-old": defaults }, threadPluginGrants: { "thread-old": grants } },
    }));
    const commands = new WorkbenchCommands(client({
      bootstrap: vi.fn(async () => ({
        apiVersion: "v1", serviceInstanceId: "service-new", state: "ready",
        privateProtocolVersion: 36,
      })),
      readIntegrationCatalog,
      readIntegrationMcp,
      readThreadSkillDefaults,
      readThreadPluginGrants,
    }), store);

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readIntegrationCatalog).toHaveBeenCalled());
    expect(store.getState().integration.catalog).toBeNull();
    expect(store.getState().integration.mcp).toBeNull();
    expect(store.getState().integration.threadSkillDefaults).toEqual({});
    expect(store.getState().integration.threadPluginGrants).toEqual({});
    nextCatalog.resolve(newCatalog);
    nextMcp.resolve(oldMcp);
    await hydration;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.threadSkillDefaults).toEqual({});
    expect(store.getState().integration.threadPluginGrants).toEqual({});
    expect(readThreadSkillDefaults).not.toHaveBeenCalled();
    expect(readThreadPluginGrants).not.toHaveBeenCalled();
  });

  it("does not let a same-instance hydrate catalog read overwrite a catalog mutation", async () => {
    const staleCatalog = deferred<IntegrationCatalogResource>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
      activeThreadId: "thread-1",
    }));
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(() => staleCatalog.promise),
      readIntegrationMcp: vi.fn(async () => newMcp),
      installPlugin: vi.fn(async () => newCatalog),
    }), store, () => "install-1");

    const hydration = commands.hydrate();
    await vi.waitFor(() => {
      expect(store.getState().integration.refreshing).toBe(true);
    });
    await commands.installPlugin("drive");
    staleCatalog.resolve(oldCatalog);
    await hydration;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mcp).toEqual(newMcp);
  });

  it("does not let a same-instance resync MCP read overwrite an MCP mutation", async () => {
    const staleMcp = deferred<IntegrationMcpResource>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
      activeThreadId: "thread-1",
    }));
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(async () => newCatalog),
      readIntegrationMcp: vi.fn(() => staleMcp.promise),
      upsertMcpServer: vi.fn(async () => newMcp),
    }), store, () => "mcp-1");

    const hydration = commands.resync(1);
    await vi.waitFor(() => {
      expect(store.getState().integration.refreshing).toBe(true);
    });
    await commands.upsertMcpServer("docs", {
      enabled: true,
      required: false,
      transport: { type: "stdioRecipe", recipeId: "fetch-uvx", recipeVersion: "1" },
    });
    staleMcp.resolve(oldMcp);
    await hydration;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mcp).toEqual(newMcp);
  });

  it("does not let a same-instance hydrate Skill-default read overwrite its mutation", async () => {
    const staleDefaults = deferred<ThreadSkillDefaultsResource>();
    const mutatedDefaults = { ...defaults, revision: 5, skills: [] };
    const freshGrants = { ...grants, revision: 8, grants: [] };
    const readThreadSkillDefaults = vi.fn(() => staleDefaults.promise);
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
      activeThreadId: "thread-1",
    }));
    const commands = new WorkbenchCommands(client({
      readThreadSkillDefaults,
      readThreadPluginGrants: vi.fn(async () => freshGrants),
      updateThreadSkillDefaults: vi.fn(async () => mutatedDefaults),
    }), store, () => "defaults-1");

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readThreadSkillDefaults).toHaveBeenCalledTimes(1));
    await commands.updateThreadSkillDefaults("thread-1", []);
    staleDefaults.resolve(defaults);
    await hydration;

    expect(store.getState().integration.threadSkillDefaults["thread-1"]).toEqual(mutatedDefaults);
    expect(store.getState().integration.threadPluginGrants["thread-1"]).toEqual(freshGrants);
  });

  it("does not let a same-instance hydrate Plugin-grant read overwrite its mutation", async () => {
    const staleGrants = deferred<ThreadPluginGrantsResource>();
    const freshDefaults = { ...defaults, revision: 5, skills: [] };
    const mutatedGrants = { ...grants, revision: 8, grants: [] };
    const readThreadPluginGrants = vi.fn(() => staleGrants.promise);
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
      activeThreadId: "thread-1",
    }));
    const commands = new WorkbenchCommands(client({
      readThreadSkillDefaults: vi.fn(async () => freshDefaults),
      readThreadPluginGrants,
      updateThreadPluginGrants: vi.fn(async () => mutatedGrants),
    }), store, () => "grants-1");

    const hydration = commands.hydrate();
    await vi.waitFor(() => expect(readThreadPluginGrants).toHaveBeenCalledTimes(1));
    await commands.updateThreadPluginGrants("thread-1", []);
    staleGrants.resolve(grants);
    await hydration;

    expect(store.getState().integration.threadSkillDefaults["thread-1"]).toEqual(freshDefaults);
    expect(store.getState().integration.threadPluginGrants["thread-1"]).toEqual(mutatedGrants);
  });

  it("does not hydrate protected integrations while signed out", async () => {
    const readIntegrationCatalog = vi.fn();
    const readIntegrationMcp = vi.fn();
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      snapshot: vi.fn(async () => ({
        ...activeSnapshot,
        state: "signedOut",
        account: { authenticated: false, access: "signedOut", capabilities: [] },
      })),
      readIntegrationCatalog,
      readIntegrationMcp,
    }), store);

    await commands.hydrate();

    expect(readIntegrationCatalog).not.toHaveBeenCalled();
    expect(readIntegrationMcp).not.toHaveBeenCalled();
    expect(store.getState().integration.catalog).toBeNull();
  });

  it("clears integrations immediately on account loss and ignores late refresh data", async () => {
    const lateCatalog = deferred<typeof newCatalog>();
    const lateMcp = deferred<typeof oldMcp>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp },
    }));
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(() => lateCatalog.promise),
      readIntegrationMcp: vi.fn(() => lateMcp.promise),
    }), store);
    const refresh = commands.refreshIntegrations();

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 2,
        authoritySource: "live",
        capabilities: [],
      },
    });
    expect(store.getState().integration.catalog).toBeNull();
    expect(store.getState().integration.mcp).toBeNull();
    lateCatalog.resolve(newCatalog);
    lateMcp.resolve(oldMcp);
    await refresh;
    expect(store.getState().integration.catalog).toBeNull();
  });

  it("refreshes scoped integration authority after integrations.updated and all authority on resync", async () => {
    const readIntegrationCatalog = vi.fn(async () => newCatalog);
    const readIntegrationMcp = vi.fn(async () => oldMcp);
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog,
      readIntegrationMcp,
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "integrations.updated", payload: { scope: "plugin", pluginId: "drive" },
    });
    await vi.waitFor(() => expect(readIntegrationCatalog).toHaveBeenCalledTimes(1));
    expect(readIntegrationMcp).not.toHaveBeenCalled();
    await commands.resync(1);

    expect(readIntegrationCatalog).toHaveBeenCalledTimes(2);
    expect(readIntegrationMcp).toHaveBeenCalledTimes(1);
  });

  it("contains a background integrations.updated refresh failure as a stable store error", async () => {
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(async () => {
        throw new LocalApiError(502, {
          code: "integration_catalog_unavailable",
          message: "Catalog unavailable.",
        });
      }),
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "integrations.updated", payload: { scope: "plugin", pluginId: "drive" },
    });

    await vi.waitFor(() => {
      expect(store.getState().integration.failure?.code).toBe("integration_catalog_unavailable");
    });
    expect(store.getState().integration.refreshing).toBe(false);
  });

  it("lets a catalog plus MCP refresh clear an older catalog-only failure", async () => {
    const catalogFailure = new LocalApiError(502, {
      code: "integration_catalog_unavailable",
      message: "Catalog unavailable.",
    });
    const readIntegrationCatalog = vi.fn()
      .mockRejectedValueOnce(catalogFailure)
      .mockResolvedValue(newCatalog);
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog,
      readIntegrationMcp: vi.fn(async () => newMcp),
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "integrations.updated", payload: { scope: "plugin", pluginId: "drive" },
    });
    await vi.waitFor(() => {
      expect(store.getState().integration.failure?.code).toBe("integration_catalog_unavailable");
    });

    await commands.refreshIntegrations();

    expect(store.getState().integration.failure).toBeNull();
  });

  it("exposes per-resource mutation state without hiding prior authority", async () => {
    const installed = deferred<typeof newCatalog>();
    const installPlugin = vi.fn(() => installed.promise);
    const { commands, store } = integrationCommands(
      { installPlugin },
      () => "install-1",
    );

    const mutation = commands.installPlugin("drive");
    expect(store.getState().integration.catalog).toBe(oldCatalog);
    expect(store.getState().integration.mutations["plugin:drive"]).toEqual({
      status: "pending",
    });
    installed.resolve(newCatalog);
    await mutation;

    expect(installPlugin).toHaveBeenCalledWith("drive", "install-1");
    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mutations["plugin:drive"]).toBeUndefined();
  });

  it("does not let an older mutation response overwrite a newer successful refresh", async () => {
    const installed = deferred<typeof oldCatalog>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog },
    }));
    const commands = new WorkbenchCommands(client({
      installPlugin: vi.fn(() => installed.promise),
      readIntegrationCatalog: vi.fn(async () => newCatalog),
    }), store, () => "install-1");

    const mutation = commands.installPlugin("drive");
    await commands.refreshIntegrations();
    installed.resolve(oldCatalog);
    await mutation;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
  });

  it("refreshes only the thread authority named by integrations.updated", async () => {
    const readIntegrationCatalog = vi.fn(async () => newCatalog);
    const readIntegrationMcp = vi.fn(async () => newMcp);
    const readThreadSkillDefaults = vi.fn(async () => defaults);
    const readThreadPluginGrants = vi.fn(async () => grants);
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
    }));
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog,
      readIntegrationMcp,
      readThreadSkillDefaults,
      readThreadPluginGrants,
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "integrations.updated", payload: { scope: "skillDefaults", threadId: "thread-1" },
    });
    await vi.waitFor(() => expect(readThreadSkillDefaults).toHaveBeenCalledTimes(1));
    expect(readThreadPluginGrants).not.toHaveBeenCalled();
    expect(readIntegrationCatalog).not.toHaveBeenCalled();
    expect(readIntegrationMcp).not.toHaveBeenCalled();

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 2, revision: 3,
      kind: "integrations.updated", payload: { scope: "pluginGrants", threadId: "thread-1" },
    });
    await vi.waitFor(() => expect(readThreadPluginGrants).toHaveBeenCalledTimes(1));
    expect(readThreadSkillDefaults).toHaveBeenCalledTimes(1);
    expect(readIntegrationCatalog).not.toHaveBeenCalled();
    expect(readIntegrationMcp).not.toHaveBeenCalled();
  });

  it("lets a skills plus plugins refresh clear an older skills-only failure", async () => {
    const skillFailure = new LocalApiError(502, {
      code: "thread_skills_unavailable",
      message: "Thread skills unavailable.",
    });
    const readThreadSkillDefaults = vi.fn()
      .mockRejectedValueOnce(skillFailure)
      .mockResolvedValue(defaults);
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({
      readThreadSkillDefaults,
      readThreadPluginGrants: vi.fn(async () => grants),
    }), store);

    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "integrations.updated", payload: { scope: "skillDefaults", threadId: "thread-1" },
    });
    await vi.waitFor(() => {
      expect(store.getState().integration.failure?.code).toBe("thread_skills_unavailable");
    });

    await commands.refreshThreadIntegrations("thread-1");

    expect(store.getState().integration.failure).toBeNull();
  });

  it("does not let a refresh started before a catalog mutation overwrite its response", async () => {
    const staleCatalog = deferred<typeof oldCatalog>();
    const installed = deferred<typeof newCatalog>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp },
    }));
    const commands = new WorkbenchCommands(client({
      readIntegrationCatalog: vi.fn(() => staleCatalog.promise),
      readIntegrationMcp: vi.fn(async () => oldMcp),
      installPlugin: vi.fn(() => installed.promise),
    }), store, () => "install-1");

    const refresh = commands.refreshIntegrations();
    await vi.waitFor(() => {
      expect(store.getState().integration.refreshing).toBe(true);
    });
    const mutation = commands.installPlugin("drive");
    staleCatalog.resolve(oldCatalog);
    await refresh;
    installed.resolve(newCatalog);
    await mutation;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
  });

  it("does not let a stale-revision recovery read overwrite a later thread refresh", async () => {
    const staleRecovery = deferred<ThreadSkillDefaultsResource>();
    const refreshed = { ...defaults, revision: 6, skills: [] };
    const readThreadSkillDefaults = vi.fn()
      .mockImplementationOnce(() => staleRecovery.promise)
      .mockResolvedValueOnce(refreshed);
    const updateThreadSkillDefaults = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "integration_revision_stale",
        message: "The integration selection revision is stale.",
      });
    });
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, threadSkillDefaults: { "thread-1": defaults }, threadPluginGrants: { "thread-1": grants } },
    }));
    const commands = new WorkbenchCommands(client({
      updateThreadSkillDefaults,
      readThreadSkillDefaults,
    }), store, () => "defaults-1");

    const mutation = commands.updateThreadSkillDefaults("thread-1", []);
    const rejected = expect(mutation).rejects.toMatchObject({
      code: "integration_revision_stale",
    });
    await vi.waitFor(() => expect(readThreadSkillDefaults).toHaveBeenCalledTimes(1));
    await commands.refreshThreadIntegrations("thread-1");
    expect(store.getState().integration.threadSkillDefaults["thread-1"]).toEqual(refreshed);
    staleRecovery.resolve({ ...defaults, revision: 5, skills: [] });
    await rejected;

    expect(store.getState().integration.threadSkillDefaults["thread-1"]).toEqual(refreshed);
  });

  it("commits independent concurrent catalog and MCP mutations", async () => {
    const installed = deferred<typeof newCatalog>();
    const upserted = deferred<typeof newMcp>();
    const store = createWorkbenchStore();
    store.setState((s) => ({
      account: active,
      serviceInstanceId: "service-1",
      integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp },
    }));
    const commands = new WorkbenchCommands(client({
      installPlugin: vi.fn(() => installed.promise),
      upsertMcpServer: vi.fn(() => upserted.promise),
    }), store, (prefix) => `${prefix}-1`);

    const catalogMutation = commands.installPlugin("drive");
    const mcpMutation = commands.upsertMcpServer("docs", {
      enabled: true,
      required: false,
      transport: { type: "stdioRecipe", recipeId: "fetch-uvx", recipeVersion: "1" },
    });
    installed.resolve(newCatalog);
    await catalogMutation;
    upserted.resolve(newMcp);
    await mcpMutation;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mcp).toEqual(newMcp);
  });

  it("lets a new account mutate while an old-epoch mutation settles in the background", async () => {
    const oldInstall = deferred<typeof oldCatalog>();
    const newInstall = deferred<typeof newCatalog>();
    const installPlugin = vi.fn()
      .mockImplementationOnce(() => oldInstall.promise)
      .mockImplementationOnce(() => newInstall.promise);
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    let requestSequence = 0;
    const commands = new WorkbenchCommands(
      client({ installPlugin }),
      store,
      (prefix) => `${prefix}-${++requestSequence}`,
    );

    const oldMutation = commands.installPlugin("drive");
    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "account.updated",
      payload: {
        ...active,
        accountEpoch: 2,
        user: { id: "user-2", email: "two@example.com", name: "Two", role: "user" },
      },
    });
    const newMutation = commands.installPlugin("drive");
    expect(installPlugin).toHaveBeenCalledTimes(2);

    oldInstall.resolve(oldCatalog);
    await oldMutation;
    expect(store.getState().integration.mutations["plugin:drive"])
      .toEqual({ status: "pending" });
    newInstall.resolve(newCatalog);
    await newMutation;

    expect(installPlugin.mock.calls.map((call) => call[1])).toEqual([
      "plugin-install-1",
      "plugin-install-2",
    ]);
    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.mutations["plugin:drive"]).toBeUndefined();
  });

  it("refreshes stale Skill defaults without retrying the rejected mutation", async () => {
    const authoritative = { ...defaults, revision: 5, skills: [] };
    const updateThreadSkillDefaults = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "integration_revision_stale",
        message: "The integration selection revision is stale.",
      });
    });
    const readThreadSkillDefaults = vi.fn(async () => authoritative);
    const { commands, store } = integrationCommands({
      updateThreadSkillDefaults,
      readThreadSkillDefaults,
    }, () => "defaults-1");
    store.setState((s) => ({
      integration: { ...s.integration, threadSkillDefaults: { "thread-1": defaults } },
    }));

    await expect(commands.updateThreadSkillDefaults("thread-1", []))
      .rejects.toMatchObject({ code: "integration_revision_stale" });

    expect(updateThreadSkillDefaults).toHaveBeenCalledTimes(1);
    expect(updateThreadSkillDefaults).toHaveBeenCalledWith("thread-1", {
      expectedRevision: 4,
      skills: [],
    }, "defaults-1");
    expect(readThreadSkillDefaults).toHaveBeenCalledTimes(1);
    expect(store.getState().integration.threadSkillDefaults["thread-1"]).toEqual(authoritative);
    expect(store.getState().integration.mutations["skillDefaults:thread-1"])
      .toEqual({
        status: "failed",
        failure: {
          status: 409,
          code: "integration_revision_stale",
          message: "The integration selection revision is stale.",
          action: null,
          retryable: null,
          diagnostic: null,
        },
      });
  });

  it("refreshes stale Plugin grants without retrying the rejected mutation", async () => {
    const authoritative = { ...grants, revision: 8, grants: [] };
    const updateThreadPluginGrants = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "integration_revision_stale",
        message: "The integration selection revision is stale.",
      });
    });
    const readThreadPluginGrants = vi.fn(async () => authoritative);
    const { commands, store } = integrationCommands({
      updateThreadPluginGrants,
      readThreadPluginGrants,
    }, () => "grants-1");
    store.setState((s) => ({
      integration: { ...s.integration, threadPluginGrants: { "thread-1": grants } },
    }));

    await expect(commands.updateThreadPluginGrants("thread-1", []))
      .rejects.toMatchObject({ code: "integration_revision_stale" });

    expect(updateThreadPluginGrants).toHaveBeenCalledTimes(1);
    expect(updateThreadPluginGrants).toHaveBeenCalledWith("thread-1", {
      expectedRevision: 7,
      grants: [],
    }, "grants-1");
    expect(readThreadPluginGrants).toHaveBeenCalledTimes(1);
    expect(store.getState().integration.threadPluginGrants["thread-1"]).toEqual(authoritative);
    expect(store.getState().integration.mutations["pluginGrants:thread-1"])
      .toEqual({
        status: "failed",
        failure: {
          status: 409,
          code: "integration_revision_stale",
          message: "The integration selection revision is stale.",
          action: null,
          retryable: null,
          diagnostic: null,
        },
      });
  });
});

describe("IntegrationCommands", () => {
  it("clears global and thread refresh busy flags during invalidation", () => {
    const { commands, store } = integrationCommands();
    store.setState((s) => ({
      integration: { ...s.integration, refreshing: true, threadRefreshing: { "thread-1": true } },
    }));

    commands.invalidateRequests();

    expect(store.getState().integration.refreshing).toBe(false);
    expect(store.getState().integration.threadRefreshing).toEqual({});
  });

  it("commits only the latest catalog refresh", async () => {
    const stale = deferred<IntegrationCatalogResource>();
    const readIntegrationCatalog = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(newCatalog);
    const { commands, store } = integrationCommands({ readIntegrationCatalog });

    const first = commands.refreshIntegrations();
    await commands.refreshIntegrations();
    stale.resolve(oldCatalog);
    await first;

    expect(store.getState().integration.catalog).toEqual(newCatalog);
  });

  it("rejects same-account authority ABA for an old Integration mutation", async () => {
    const oldInstall = deferred<typeof oldCatalog>();
    const newInstall = deferred<typeof newCatalog>();
    const installPlugin = vi.fn()
      .mockImplementationOnce(() => oldInstall.promise)
      .mockImplementationOnce(() => newInstall.promise);
    const store = createWorkbenchStore();
    store.setState({ account: active, serviceInstanceId: "service-1" });
    const commands = new WorkbenchCommands(client({ installPlugin }), store);

    const oldMutation = commands.installPlugin("drive");
    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 2,
        authoritySource: "live",
        capabilities: [],
      },
    });
    commands.acceptEvent({
      serviceInstanceId: "service-1", sequence: 2, revision: 3,
      kind: "account.updated", payload: { ...active, accountEpoch: 3 },
    });
    const newMutation = commands.installPlugin("drive");

    oldInstall.resolve(oldCatalog);
    await oldMutation;
    expect(store.getState().integration.catalog).not.toEqual(oldCatalog);
    expect(store.getState().integration.mutations["plugin:drive"])
      .toEqual({ status: "pending" });

    newInstall.resolve(newCatalog);
    await newMutation;
    expect(store.getState().integration.catalog).toEqual(newCatalog);
  });

  it("does not publish a stale catalog read failure after a newer refresh", async () => {
    const stale = deferred<IntegrationCatalogResource>();
    const failure = new LocalApiError(503, {
      code: "integration_catalog_stale_failure",
      message: "Old catalog read failed.",
    });
    const readIntegrationCatalog = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(newCatalog);
    const { commands, store } = integrationCommands({ readIntegrationCatalog });

    const first = commands.refreshIntegrations();
    await commands.refreshIntegrations();
    stale.reject(failure);
    await expect(first).rejects.toBe(failure);

    expect(store.getState().integration.catalog).toEqual(newCatalog);
    expect(store.getState().integration.failure).toBeNull();
  });
});

function integrationCommands(
  overrides: Record<string, unknown> = {},
  createId?: (prefix: string) => string,
) {
  const store = createWorkbenchStore();
  store.setState((s) => ({
    account: active,
    serviceInstanceId: "service-1",
    integration: { ...s.integration, catalog: oldCatalog, mcp: oldMcp },
  }));
  let sequence = 0;
  const requestId = createId
    ?? ((prefix: string) => `${prefix}-${++sequence}`);
  const commands = new IntegrationCommands({
    client: client(overrides),
    mutations: new MutationCoordinator(store, requestId),
    requestId,
    store,
  });
  return { commands, store };
}
