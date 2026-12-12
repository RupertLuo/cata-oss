import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  PendingInteraction,
  ProductSnapshot,
  ProviderCatalogResource,
  TurnStartResource,
} from "../local-backend/contracts";
import type { LocalApiClient } from "../local-backend/local-api-client";
import { WorkbenchCommands } from "./commands";
import {
  createWorkbenchStore,
  reconcileSelectedModel,
  selectComposerModels,
  selectFeatureModel,
  selectReadyModel,
  selectReadyModels,
  selectHistoryRerunForActiveThread,
  selectOrderedArchivedThreadIds,
  selectOrderedThreadIds,
  upsertProjectTask,
} from "./workbench-store";

const signedOut: AccountSnapshot = {
  authenticated: false,
  access: "signedOut",
  capabilities: [],
};

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: ["skill.market-research-report"],
};

function snapshot(account: AccountSnapshot): ProductSnapshot {
  return {
    revision: 1,
    state: account.access === "active" ? "ready" : "signedOut",
    account,
    runtime: { connected: true, privateProtocolVersion: 36 },
  };
}

function client(overrides: Partial<LocalApiClient> = {}): LocalApiClient {
  return {
    bootstrap: vi.fn(async () => ({
      apiVersion: "v1" as const,
      serviceInstanceId: "service-1",
      state: "ready" as const,
      privateProtocolVersion: 36,
    })),
    snapshot: vi.fn(async () => snapshot(signedOut)),
    accountStatus: vi.fn(async () => signedOut),
    login: vi.fn(),
    register: vi.fn(),
    redeem: vi.fn(),
    logout: vi.fn(),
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
    readAutoCompactSettings: vi.fn(async () => ({
      enabled: true,
      scope: "total" as const,
    })),
    readAccountUsage: vi.fn(async () => ({
      rateLimits: { status: "unavailable" as const },
      tokenUsage: { status: "unavailable" as const },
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
    readRuntimeDiagnostics: vi.fn(),
    readMeetingTranscription: vi.fn(async () => ({
      sessionId: null,
      source: null,
      state: "idle" as const,
      elapsedMs: 0,
      segments: [],
      transcriptPath: null,
      errorCode: null,
    })),
    updateAutoCompactSettings: vi.fn(),
    listAutomationMutationRecoveries: vi.fn(async () => ({ data: [] })),
    listAutomationPage: vi.fn(async () => ({
      representation: "page.v1" as const, data: [], nextCursor: null,
    })),
    prewarmCapabilities: vi.fn(async (releases) => ({ ready: releases })),
    listThreads: vi.fn(async () => ({
      representation: "summary.v1" as const, data: [], nextCursor: null,
    })),
    listThreadMetadata: vi.fn(async () => ({ data: [] })),
    listProjects: vi.fn(async () => ({ data: [] })),
    openProject: vi.fn(),
    removeProject: vi.fn(),
    listTasks: vi.fn(async () => ({ data: [] })),
    createTask: vi.fn(),
    renameTask: vi.fn(),
    moveTask: vi.fn(),
    archiveTask: vi.fn(),
    readPlacement: vi.fn(async (threadId) => ({
      threadId,
      target: { type: "temporary" as const },
      revision: 0,
      updatedAt: 0,
    })),
    movePlacement: vi.fn(),
    listFiles: vi.fn(async (target, query = {}) => ({
      rootKey: `${target.type === "project" ? "project" : "thread"}:${target.type === "project" ? target.projectId : target.threadId}`,
      directory: query.directory ?? "",
      entries: [],
      newEntries: [],
      nextOffset: null,
      revision: "revision-1",
    })),
    readFileInvalidations: vi.fn(async (target) => ({
      rootKey: `${target.type === "project" ? "project" : "thread"}:${target.type === "project" ? target.projectId : target.threadId}`,
      revision: 0,
      changedPaths: [],
      fullRescan: false,
    })),
    searchFiles: vi.fn(async (_target, query) => ({ query, matches: [] })),
    startThread: vi.fn(),
    readThread: vi.fn(),
    resumeThread: vi.fn(),
    deleteThread: vi.fn(),
    startTurn: vi.fn(),
    interruptTurn: vi.fn(),
    respondToInteraction: vi.fn(),
    selectedChannel: {
      followedCompanies: {},
      rss: {},
      wechat: {},
    },
    researchRepository: { brokerReports: {} },
    transferStation: {
      list: vi.fn(async () => ({ items: [] })),
      add: vi.fn(),
      remove: vi.fn(),
      clear: vi.fn(),
      resolve: vi.fn(),
      retry: vi.fn(),
    },
    createEventSocket: vi.fn(),
    ...overrides,
  } as LocalApiClient;
}

describe("WorkbenchCommands", () => {
  it("keeps a ready qualified model and falls back only to a ready default", () => {
    const catalog: ProviderCatalogResource = {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified",
        models: [
          { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
        ],
      }],
      searchServices: [],
    };
    expect(reconcileSelectedModel(catalog, "deepseek/deepseek-v4-flash"))
      .toBe("deepseek/deepseek-v4-flash");
    expect(reconcileSelectedModel(catalog, "unknown/model"))
      .toBe("deepseek/deepseek-v4-pro");

    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "ready",
      providerCatalog: catalog,
      selectedModelId: "deepseek/deepseek-v4-flash",
    });
    expect(selectReadyModel(store.getState())).toMatchObject({
      modelId: "deepseek/deepseek-v4-flash",
      modelProvider: "catalyst",
      providerId: "deepseek",
    });

    catalog.modelProviders[0].credentialStatus = "unverified";
    expect(reconcileSelectedModel(catalog, "deepseek/deepseek-v4-flash")).toBeNull();
  });

  it("keeps the last verified model catalog usable while it revalidates", () => {
    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "loading",
      selectedModelId: "deepseek/deepseek-v4-pro",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: "deepseek/deepseek-v4-pro",
            displayName: "V4 Pro",
            reserved: false,
          }],
        }],
        searchServices: [],
      },
    });

    expect(selectComposerModels(store.getState()).map((model) => model.modelId))
      .toEqual(["deepseek/deepseek-v4-pro"]);
    expect(selectReadyModel(store.getState())?.modelId)
      .toBe("deepseek/deepseek-v4-pro");
  });

  it("keeps the authoritative ready-model catalog intact for non-Composer consumers", () => {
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
            models: [
              { id: "deepseek/deepseek-v4-flash", displayName: "DeepSeek V4 Flash", reserved: false },
              { id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false },
            ],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [
              { id: "qwen/qwen3.7-plus", displayName: "Qwen3.7 Plus", reserved: false },
              { id: "qwen/qwen3.8-max", displayName: "Qwen3.8 Max", reserved: false },
            ],
          },
        ],
        searchServices: [],
      },
    });

    expect(selectReadyModels(store.getState()).map((model) => model.modelId)).toEqual([
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-pro",
      "qwen/qwen3.7-plus",
      "qwen/qwen3.8-max",
    ]);
  });

  it("never offers a reserved model, and does not fall back to one", () => {
    // PPT Pro's model stays in the catalog so its spend stays attributable, but the
    // command port rejects any ordinary thread that asks for it — offering it here
    // would only produce a failed thread start.
    const store = createWorkbenchStore();
    const catalog = {
      defaultModel: "openai/gpt-5.6-sol",
      modelProviders: [
        {
          id: "openai",
          displayName: "OpenAI",
          selectable: true,
          credentialStatus: "managed" as const,
          models: [{ id: "openai/gpt-5.6-sol", displayName: "GPT-5.6", reserved: true }],
        },
        {
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [{ id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false }],
        },
      ],
      searchServices: [],
    };
    store.setState({ catalogStatus: "ready", providerCatalog: catalog });

    expect(selectReadyModels(store.getState()).map((model) => model.modelId)).toEqual([
      "deepseek/deepseek-v4-pro",
    ]);
    expect(selectReadyModel(store.getState(), "openai/gpt-5.6-sol")).toBeNull();
    // Reserved even as the catalog default, so reconciliation has to look past it.
    expect(reconcileSelectedModel(catalog, "openai/gpt-5.6-sol")).toBe("deepseek/deepseek-v4-pro");
  });

  it("reconciles both retired Flash selections to the unified default", () => {
    const catalog = {
      defaultModel: "deepseek/deepseek-flash",
      modelProviders: [{ id: "deepseek", displayName: "DeepSeek", selectable: true,
        credentialStatus: "managed" as const,
        models: [{ id: "deepseek/deepseek-flash", displayName: "Flash", reserved: false }],
      }], searchServices: [],
    };
    for (const oldId of ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"]) {
      expect(reconcileSelectedModel(catalog, oldId)).toBe("deepseek/deepseek-flash");
    }
  });

  it("publishes the offered models to the Composer while a feature still reaches its reserved one", () => {
    const store = createWorkbenchStore();
    // Runtime controls the ordinary model offer; the Renderer only removes feature-reserved models.
    const catalog = {
      defaultModel: "qwen/qwen3.7-plus",
      modelProviders: [
        {
          id: "openai",
          displayName: "OpenAI",
          selectable: true,
          credentialStatus: "managed" as const,
          models: [{ id: "openai/gpt-5.6-sol", displayName: "GPT-5.6 Sol", reserved: true }],
        },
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
            { id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false },
            { id: "deepseek/deepseek-v4-flash", displayName: "DeepSeek V4 Flash", reserved: false },
            {
              id: "deepseek/deepseek-v4-flash-vision-exp",
              displayName: "DeepSeek V4 Flash Vision Experimental",
              reserved: false,
            },
          ],
        },
      ],
      searchServices: [],
    };
    store.setState({ catalogStatus: "ready", providerCatalog: catalog });
    const state = store.getState();

    // Both selectors preserve Runtime order after removing the reserved model.
    expect(selectReadyModels(state).map((model) => model.modelId)).toEqual([
      "qwen/qwen3.7-plus",
      "qwen/qwen3.8-max",
      "deepseek/deepseek-v4-pro",
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-flash-vision-exp",
    ]);
    expect(selectComposerModels(state).map((model) => model.modelId))
      .toEqual([
        "qwen/qwen3.7-plus",
        "qwen/qwen3.8-max",
        "deepseek/deepseek-v4-pro",
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4-flash-vision-exp",
      ]);

    // A reserved model is withheld from both, so a feature bound to one has to
    // resolve it explicitly — reading it back out of the offer yields nothing.
    expect(selectReadyModel(state, "openai/gpt-5.6-sol")).toBeNull();
    expect(selectFeatureModel(state, "openai/gpt-5.6-sol")).toMatchObject({
      modelId: "openai/gpt-5.6-sol",
      modelProvider: "catalyst",
      providerId: "openai",
    });

    // Unknown selections reconcile to Runtime's advertised default.
    expect(reconcileSelectedModel(catalog, null)).toBe("qwen/qwen3.7-plus");
    expect(reconcileSelectedModel(catalog, "deepseek/deepseek-v4-pro"))
      .toBe("deepseek/deepseek-v4-pro");
    expect(reconcileSelectedModel(catalog, "qwen/qwen3.8-max")).toBe("qwen/qwen3.8-max");
    expect(reconcileSelectedModel(catalog, "qwen/qwen3.7-max"))
      .toBe("qwen/qwen3.7-plus");
    expect(reconcileSelectedModel(catalog, "qwen/qwen3.7-plus")).toBe("qwen/qwen3.7-plus");
  });

  it("keeps the Composer usable when the published model is out of reach", () => {
    // Falling back to null here would disable the composer with no way back.
    const catalog = {
      defaultModel: "unknown/model",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified" as const,
        models: [{ id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false }],
      }],
      searchServices: [],
    };

    expect(reconcileSelectedModel(catalog, null)).toBe("deepseek/deepseek-v4-pro");
    expect(reconcileSelectedModel(catalog, "deepseek/deepseek-v4-pro"))
      .toBe("deepseek/deepseek-v4-pro");
  });

  it("resolves a history rerun from either its source or active fork ID", () => {
    const state = createWorkbenchStore();
    const status = { phase: "reading" as const, forkThreadId: "fork-id" };
    state.setState({ historyRerunBySource: { source: status } });

    expect(selectHistoryRerunForActiveThread(state.getState(), "source")).toEqual({
      sourceThreadId: "source",
      status,
    });
    expect(selectHistoryRerunForActiveThread(state.getState(), "fork-id")).toEqual({
      sourceThreadId: "source",
      status,
    });
    expect(selectHistoryRerunForActiveThread(state.getState(), "other")).toBeUndefined();
  });
  it("orders pinned threads first while preserving service order within each partition", () => {
    const state = createWorkbenchStore();
    state.setState({
      threadOrder: ["normal", "pinned-b", "pinned-a"],
      threadMetadata: {
        "pinned-b": { threadId: "pinned-b", pinned: true },
        "pinned-a": { threadId: "pinned-a", pinned: true },
      },
    });

    expect(selectOrderedThreadIds(state.getState())).toEqual([
      "pinned-b",
      "pinned-a",
      "normal",
    ]);
    state.setState({ archivedThreadOrder: ["normal", "pinned-a"] });
    expect(selectOrderedArchivedThreadIds(state.getState())).toEqual([
      "pinned-a",
      "normal",
    ]);
  });
  it("replaces an existing group immutably without changing sibling order", () => {
    const first = {
      id: "first",
      projectId: "project-1",
      parentTaskId: null,
      title: "First",
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const second = { ...first, id: "second", title: "Second" };
    const tasks = { "project-1": [first, second] };

    const updated = upsertProjectTask(tasks, { ...first, title: "Renamed" });

    expect(updated).not.toBe(tasks);
    expect(updated["project-1"]).not.toBe(tasks["project-1"]);
    expect(updated["project-1"].map((task) => task.id)).toEqual(["first", "second"]);
    expect(updated["project-1"][0].title).toBe("Renamed");
  });

  it("coalesces the same pending exact Skill set onto one request ID", async () => {
    let resolve!: () => void;
    const prewarmCapabilities = vi.fn(
      () => new Promise<{ ready: [] }>((done) => {
        resolve = () => done({ ready: [] });
      }),
    );
    const api = client({ prewarmCapabilities });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "prewarm-1");
    const skills = [{ id: "skill-1", version: "1.0.0" }];

    const first = commands.prewarmCapabilities(skills);
    const second = commands.prewarmCapabilities(skills);

    expect(prewarmCapabilities).toHaveBeenCalledTimes(1);
    expect(prewarmCapabilities).toHaveBeenCalledWith(skills, "prewarm-1");
    resolve();
    await Promise.all([first, second]);
  });
  it("hydrates the signed-out gate without loading protected resources", async () => {
    const api = client();
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    await commands.hydrate();

    expect(store.getState().rootState).toBe("signedOut");
    expect(api.listCapabilities).not.toHaveBeenCalled();
    expect(api.listThreads).not.toHaveBeenCalled();
    expect(api.readAccountUsage).not.toHaveBeenCalled();
  });

  it("hydrates active account, public capabilities, and threads", async () => {
    const api = client({
      snapshot: vi.fn(async () => snapshot(active)),
      listCapabilities: vi.fn(async () => ({
        data: [{ id: "skill-1", version: "1.0.0", kind: "skill" as const }],
      })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const,
        data: [
          {
            id: "thread-1",
            name: null,
            preview: "hello",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:\\workspace",
            turns: [],
          },
        ],
        nextCursor: null,
      })),
    });
    const store = createWorkbenchStore();

    await new WorkbenchCommands(api, store, () => "request-1").hydrate();

    expect(store.getState()).toMatchObject({
      rootState: "ready",
      activeThreadId: null,
      threadOrder: ["thread-1"],
    });
    expect(store.getState().capabilities[0].id).toBe("skill-1");
  });

  it("reuses a failed turn request ID and never stores the prompt", async () => {
    const completed: TurnStartResource = {
      clientRequestId: "turn-request-1",
      threadId: "thread-1",
      turnId: "turn-1",
      presentation: { visibleSkills: [], selectedSkills: [] },
    };
    const startTurn = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(completed);
    const api = client({ startTurn });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "turn-request-1");
    const request = {
      prompt: "secret prompt",
      explicitSkills: [],
      externalCapabilities: [],
    };

    await expect(commands.startTurn("thread-1", request)).rejects.toThrow();
    await expect(commands.startTurn("thread-1", request)).resolves.toEqual(completed);

    expect(startTurn.mock.calls.map((call) => call[2])).toEqual([
      "turn-request-1",
      "turn-request-1",
    ]);
    expect(JSON.stringify(store.getState())).not.toContain("secret prompt");
  });

  it("coordinates the full thread and single-use interaction command lifecycle", async () => {
    const thread = {
      id: "thread-1",
      name: null,
      preview: "hello",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:\\workspace",
      turns: [],
    };
    const api = client({
      startThread: vi.fn(async () => thread),
      startTurn: vi.fn(async () => ({
        clientRequestId: "request-2",
        threadId: "thread-1",
        turnId: "turn-1",
        presentation: { visibleSkills: [], selectedSkills: [] },
      })),
      readThread: vi.fn(async () => thread),
      interruptTurn: vi.fn(async () => undefined),
      respondToInteraction: vi.fn(async () => undefined),
      deleteThread: vi.fn(async () => undefined),
    });
    let requestNumber = 0;
    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "ready",
      selectedModelId: "deepseek/deepseek-v4-pro",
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
    });
    const commands = new WorkbenchCommands(
      api,
      store,
      (prefix) => `${prefix}-${++requestNumber}`,
    );
    const interaction: PendingInteraction = {
      id: "interaction-1",
      expiresAtMs: Date.now() + 60_000,
      kind: "commandApproval" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
    };

    await commands.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
      model: "deepseek/deepseek-v4-pro",
      modelProvider: "catalyst",
    });
    await commands.startTurn("thread-1", {
      prompt: "use selected skill",
      explicitSkills: [{ id: "skill-1", version: "1.0.0" }],
    });
    await commands.readThread("thread-1");
    await commands.interruptTurn("thread-1", "turn-1");
    await commands.respondToInteraction(interaction, {
      type: "approval",
      decision: "decline",
    });
    await expect(
      commands.respondToInteraction(interaction, {
        type: "approval",
        decision: "accept",
      }),
    ).rejects.toMatchObject({ code: "interaction_not_pending" });
    await commands.deleteThread("thread-1");

    expect(api.startTurn).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        explicitSkills: [{ id: "skill-1", version: "1.0.0" }],
      }),
      "turn-2",
    );
    expect(api.respondToInteraction).toHaveBeenCalledTimes(1);
    expect(api.interruptTurn).toHaveBeenCalledTimes(1);
    expect(api.deleteThread).toHaveBeenCalledTimes(1);
    expect(store.getState().threads).toEqual({});
    expect(JSON.stringify(store.getState())).not.toContain("use selected skill");
  });

  it("rebuilds authoritative state and advances the event cursor after resync", async () => {
    const api = client({
      snapshot: vi.fn(async () => snapshot(active)),
      listCapabilities: vi.fn(async () => ({ data: [] })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [], nextCursor: null,
      })),
    });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    await commands.resync(17);

    expect(store.getState()).toMatchObject({
      rootState: "ready",
      lastSequence: 17,
      resyncRequired: false,
    });
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(api.readAccountUsage).toHaveBeenCalledTimes(1);
  });

  it("restores authoritative pending interactions and resets completed IDs on resync", async () => {
    const interaction: PendingInteraction = {
      id: "interaction-1",
      expiresAtMs: Date.now() + 60_000,
      kind: "commandApproval" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      approvalChoices: [{ id: "decline", label: "Decline" }],
    };
    const respondToInteraction = vi.fn(async () => undefined);
    const api = client({
      snapshot: vi.fn(async () => snapshot(active)),
      listInteractions: vi.fn(async () => ({ data: [interaction] })),
      respondToInteraction,
    });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    await commands.respondToInteraction(interaction, {
      type: "approval",
      decision: "decline",
    });
    await commands.resync(19);

    expect(store.getState().interactions).toEqual({ "interaction-1": interaction });
    await expect(
      commands.respondToInteraction(interaction, {
        type: "approval",
        decision: "decline",
      }),
    ).resolves.toBeUndefined();
    expect(respondToInteraction).toHaveBeenCalledTimes(2);
  });

  it("replays interaction events that arrive after the authoritative list but before resync commit", async () => {
    const stale: PendingInteraction = {
      id: "interaction-stale",
      expiresAtMs: Date.now() + 60_000,
      kind: "fileApproval",
      threadId: "thread-1",
    };
    const current: PendingInteraction = {
      id: "interaction-current",
      expiresAtMs: Date.now() + 60_000,
      kind: "commandApproval",
      threadId: "thread-1",
      approvalChoices: [{ id: "decline", label: "Decline" }],
    };
    let listReturned!: () => void;
    const listed = new Promise<void>((resolve) => {
      listReturned = resolve;
    });
    let releaseSettings!: () => void;
    const settings = new Promise<{ enabled: true; scope: "total" }>((resolve) => {
      releaseSettings = () => resolve({ enabled: true, scope: "total" });
    });
    const api = client({
      snapshot: vi.fn(async () => snapshot(active)),
      listInteractions: vi.fn(async () => {
        listReturned();
        return { data: [stale] };
      }),
      readAutoCompactSettings: vi.fn(() => settings),
    });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    const resync = commands.resync(17);
    await listed;
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 18,
      revision: 2,
      kind: "interaction.updated",
      payload: { data: [current] },
    });
    releaseSettings();
    await resync;

    expect(store.getState().interactions).toEqual({
      "interaction-current": current,
    });
    expect(store.getState().lastSequence).toBe(18);
  });

  it("replays a terminal interaction event over a stale authoritative pending list", async () => {
    const stale: PendingInteraction = {
      id: "interaction-stale",
      expiresAtMs: Date.now() + 60_000,
      kind: "fileApproval",
      threadId: "thread-1",
    };
    let listReturned!: () => void;
    const listed = new Promise<void>((resolve) => {
      listReturned = resolve;
    });
    let releaseSettings!: () => void;
    const settings = new Promise<{ enabled: true; scope: "total" }>((resolve) => {
      releaseSettings = () => resolve({ enabled: true, scope: "total" });
    });
    const api = client({
      snapshot: vi.fn(async () => snapshot(active)),
      listInteractions: vi.fn(async () => {
        listReturned();
        return { data: [stale] };
      }),
      readAutoCompactSettings: vi.fn(() => settings),
    });
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(api, store, () => "request-1");

    const resync = commands.resync(31);
    await listed;
    commands.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 32,
      revision: 2,
      kind: "interaction.updated",
      payload: { data: [] },
    });
    releaseSettings();
    await resync;

    expect(store.getState().interactions).toEqual({});
    expect(store.getState().lastSequence).toBe(32);
  });

  it("commits a frame of streaming snapshots once while preserving every sequence", () => {
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client(), store, () => "request-1");
    let commits = 0;
    const unsubscribe = store.subscribe(() => { commits += 1; });
    const thread = (text: string) => ({
      id: "thread-1",
      name: null,
      preview: "hello",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [{
        id: "turn-1",
        state: "inProgress" as const,
        items: [{
          id: "agent-1",
          kind: "agentMessage" as const,
          state: "streaming" as const,
          text,
        }],
      }],
    });

    // Fold-driven: a seed snapshot followed by a live agent-message delta, batched into one frame.
    commands.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 2,
        kind: "thread.updated",
        payload: thread("a"),
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 3,
        kind: "item/agentMessage/delta",
        payload: { threadId: "thread-1", turnId: "turn-1", itemId: "agent-1", delta: "b" },
      },
    ]);

    unsubscribe();
    expect(commits).toBe(1);
    expect(store.getState().lastSequence).toBe(2);
    expect(store.getState().threads["thread-1"].turns[0].items[0].text).toBe("ab");
  });

  it("keeps the shell but marks it degraded when the event stream disconnects", () => {
    const socket = {
      close: vi.fn(),
      onclose: null as ((event: CloseEvent) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onopen: null as ((event: Event) => void) | null,
    } as unknown as WebSocket;
    const api = client({ createEventSocket: vi.fn(() => socket) });
    const store = createWorkbenchStore();
    store.setState({ rootState: "ready" });
    const commands = new WorkbenchCommands(api, store, () => "request-1");
    const disconnect = commands.connectEvents();

    socket.onopen?.(new Event("open"));
    expect(store.getState().connection).toBe("live");
    socket.onclose?.(new CloseEvent("close"));
    expect(store.getState()).toMatchObject({
      connection: "reconnecting",
      rootState: "degraded",
    });

    disconnect();
  });

  it("resyncs authoritative state after the event stream reconnects", async () => {
    vi.useFakeTimers();
    const socket = () =>
      ({
        close: vi.fn(),
        onclose: null,
        onerror: null,
        onmessage: null,
        onopen: null,
      }) as unknown as WebSocket;
    const first = socket();
    const second = socket();
    const api = client({
      createEventSocket: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second),
      snapshot: vi.fn(async () => snapshot(active)),
      listCapabilities: vi.fn(async () => ({ data: [] })),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [], nextCursor: null,
      })),
    });
    const store = createWorkbenchStore();
    store.setState({
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 9,
    });
    const commands = new WorkbenchCommands(api, store, () => "request-1");
    const disconnect = commands.connectEvents();

    first.onopen?.(new Event("open"));
    first.onclose?.(new CloseEvent("close"));
    await vi.advanceTimersByTimeAsync(500);
    second.onopen?.(new Event("open"));
    await vi.waitFor(() => expect(store.getState().rootState).toBe("ready"));

    expect(store.getState()).toMatchObject({
      connection: "live",
      lastSequence: 9,
      rootState: "ready",
    });
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    disconnect();
    vi.useRealTimers();
  });

  it("waits for a required resync before reconnecting the event stream", async () => {
    vi.useFakeTimers();
    let resolveSnapshot!: (value: ProductSnapshot) => void;
    const pendingSnapshot = new Promise<ProductSnapshot>((resolve) => {
      resolveSnapshot = resolve;
    });
    const socket = () =>
      ({
        close: vi.fn(),
        onclose: null,
        onerror: null,
        onmessage: null,
        onopen: null,
      }) as unknown as WebSocket;
    const first = socket();
    const second = socket();
    const createEventSocket = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const api = client({
      createEventSocket,
      snapshot: vi.fn(() => pendingSnapshot),
      listThreads: vi.fn(async () => ({
        representation: "summary.v1" as const, data: [], nextCursor: null,
      })),
    });
    const store = createWorkbenchStore();
    store.setState({
      rootState: "ready",
      serviceInstanceId: "service-1",
      lastSequence: 9,
    });
    const commands = new WorkbenchCommands(api, store, () => "request-1");
    const disconnect = commands.connectEvents();

    try {
      first.onopen?.(new Event("open"));
      first.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify({ kind: "resyncRequired", latest: 25 }),
      }));
      first.onclose?.(new CloseEvent("close"));

      await vi.advanceTimersByTimeAsync(2_000);
      expect(createEventSocket).toHaveBeenCalledTimes(1);

      resolveSnapshot(snapshot(active));
      await vi.waitFor(() => expect(createEventSocket).toHaveBeenCalledTimes(2));
      expect(createEventSocket).toHaveBeenLastCalledWith(25);
    } finally {
      disconnect();
      vi.useRealTimers();
    }
  });
});


it("reconciles the new-task Flash preference without removing runnable legacy IDs", () => {
  const ids = ["deepseek/deepseek-flash", "deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"];
  const catalog = {
    defaultModel: ids[0],
    modelProviders: [{ id: "deepseek", displayName: "DeepSeek", selectable: true,
      credentialStatus: "managed" as const,
      models: ids.map(id => ({ id, displayName: id, reserved: false })),
    }], searchServices: [],
  };
  const store = createWorkbenchStore();
  store.setState({ providerCatalog: catalog, catalogStatus: "ready" });
  for (const legacy of ids.slice(1)) {
    expect(reconcileSelectedModel(catalog, legacy)).toBe(ids[0]);
    expect(selectReadyModel(store.getState(), legacy)?.modelId).toBe(legacy);
  }
  expect(selectReadyModels(store.getState()).map(model => model.modelId)).toEqual(ids);
  const legacyCatalog = { ...catalog, modelProviders: [{ ...catalog.modelProviders[0], models: catalog.modelProviders[0].models.slice(1) }] };
  expect(reconcileSelectedModel(legacyCatalog, ids[1])).toBe(ids[1]);
});
