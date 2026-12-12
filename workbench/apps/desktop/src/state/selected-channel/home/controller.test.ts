import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  ThreadResource,
  TurnStartRequest,
  TurnStartResource,
} from "../../../local-backend/contracts";
import type {
  HomeClient,
  HomeConversationListResource,
  HomeConversationStartResource,
} from "../../../local-backend/selected-channel/home";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createWorkbenchStore } from "../../workbench-store";
import { HomeChannelController } from "./controller";

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
  user: { id: "account-a", email: "a@example.com", name: "A", role: "user" },
};

const turnRequest: TurnStartRequest = {
  prompt: "继续",
  attachments: [],
};

function homeThread(id: string, name = "首页对话"): ThreadResource {
  return {
    id,
    name,
    preview: "问题",
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "/workspace",
    threadSource: "catalyst:selected-channel:home",
    turns: [],
  };
}

function turnStart(threadId: string, requestId = "request"): TurnStartResource {
  return {
    clientRequestId: requestId,
    threadId,
    turnId: "turn-1",
    presentation: { visibleSkills: [], selectedSkills: [] },
  };
}

function startResource(thread: ThreadResource): HomeConversationStartResource {
  return {
    conversation: { thread, createdAtMs: 1, updatedAtMs: 2 },
    turn: turnStart(thread.id),
  };
}

function listResource(
  threads: ThreadResource[],
  selectedThreadId: string | null,
): HomeConversationListResource {
  return {
    data: threads.map((thread, index) => ({
      thread,
      createdAtMs: index + 1,
      updatedAtMs: index + 2,
    })),
    selectedThreadId,
  };
}

function client(overrides: Partial<HomeClient> = {}): HomeClient {
  return {
    list: vi.fn(async () => listResource([], null)),
    start: vi.fn(),
    select: vi.fn(async () => listResource([], null)),
    startTurn: vi.fn(),
    rerun: vi.fn(),
    startSideConversation: vi.fn(),
    startSideTurn: vi.fn(),
    steerTurn: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  } as HomeClient;
}

function activeStore() {
  const store = createWorkbenchStore();
  store.setState({
    account: active,
    activeThreadId: "ordinary-thread",
    rootState: "ready",
    serviceInstanceId: "service-1",
    threadOrder: ["ordinary-thread"],
  });
  return store;
}

const requestId = (prefix: string) => `request-${prefix}`;

describe("HomeChannelController", () => {
  it("retains diagnostic-bearing read and mutation failures without cross-clearing", async () => {
    const readFailure = diagnosticFailure("home_history_unavailable", "History unavailable.");
    const renameFailure = diagnosticFailure("home_rename_unavailable", "Rename unavailable.");
    const store = activeStore();
    const controller = new HomeChannelController(client({
      list: vi.fn().mockRejectedValue(readFailure),
      rename: vi.fn().mockRejectedValue(renameFailure),
    }), store, requestId);

    await expect(controller.load()).rejects.toBe(readFailure);
    expect(store.getState().selectedChannel.home.readFailure).toMatchObject({
      code: "home_history_unavailable",
      diagnostic: { rawCode: "raw_home_history_unavailable" },
    });

    await expect(controller.rename("home-1", "新名称")).rejects.toBe(renameFailure);
    expect(store.getState().selectedChannel.home.mutationFailures.renaming).toMatchObject({
      code: "home_rename_unavailable",
      diagnostic: { rawCode: "raw_home_rename_unavailable" },
    });
    expect(store.getState().selectedChannel.home.readFailure?.code)
      .toBe("home_history_unavailable");
  });

  it("presents selected_channel_home_unavailable while retaining history and allowing retry", async () => {
    const unavailable = diagnosticFailure(
      "selected_channel_home_unavailable",
      "Selected Channel Home unavailable.",
    );
    const retained = homeThread("home-retained");
    const list = vi.fn()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(listResource([retained], retained.id));
    const store = activeStore();
    store.setState((state) => ({
      threads: { ...state.threads, [retained.id]: retained },
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: [retained.id],
          selectedThreadId: retained.id,
          draft: false,
          status: "ready",
        },
      },
    }));
    const controller = new HomeChannelController(client({ list }), store, requestId);

    await expect(controller.load()).rejects.toBe(unavailable);

    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: [retained.id],
      selectedThreadId: retained.id,
      draft: false,
      status: "error",
      readFailure: {
        status: 503,
        code: "selected_channel_home_unavailable",
        message: "精选频道首页暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "raw_selected_channel_home_unavailable",
          rawMessage: "Selected Channel Home unavailable. Raw detail.",
          rawAction: null,
        },
      },
    });
    expect(store.getState().threads[retained.id]).toBe(retained);

    await controller.load();
    expect(store.getState().selectedChannel.home.readFailure).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("loads and reconciles an effective Home selection without changing ordinary navigation", async () => {
    const prior = homeThread("home-1");
    const incoming = { ...prior, turns: [] };
    const store = activeStore();
    store.setState((state) => ({ threads: { ...state.threads, [prior.id]: prior } }));
    const controller = new HomeChannelController(client({
      list: vi.fn(async () => listResource([incoming], incoming.id)),
    }), store, requestId);

    await controller.load();

    expect(store.getState().selectedChannel.home).toEqual({
      conversationIds: ["home-1"],
      selectedThreadId: "home-1",
      draft: false,
      status: "ready",
      mutations: idleMutations(),
      readFailure: null,
      mutationFailures: idleMutationFailures(),
    });
    expect(store.getState().threads["home-1"]).toBe(prior);
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
    expect(store.getState().threadOrder).toEqual(["ordinary-thread"]);
  });

  it("enters a draft when no effective selection exists and newDraft stays session-local", async () => {
    const home = homeThread("home-1");
    const api = client({ list: vi.fn(async () => listResource([home], null)) });
    const store = activeStore();
    const controller = new HomeChannelController(api, store, requestId);

    await controller.load();
    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: ["home-1"],
      selectedThreadId: null,
      draft: true,
    });
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          selectedThreadId: "home-1",
          draft: false,
        },
      },
    }));
    controller.newDraft();
    expect(store.getState().selectedChannel.home).toMatchObject({
      selectedThreadId: null,
      draft: true,
      mutationFailures: idleMutationFailures(),
    });
    expect(api.select).not.toHaveBeenCalled();
  });

  it("selects history through the Home client and never activates ordinary navigation", async () => {
    const home = homeThread("home-1");
    const api = client({
      select: vi.fn(async () => listResource([home], home.id)),
    });
    const store = activeStore();
    const controller = new HomeChannelController(api, store, requestId);

    await controller.select(home.id);

    expect(api.select).toHaveBeenCalledWith(home.id, "request-home-select");
    expect(store.getState().selectedChannel.home).toMatchObject({
      selectedThreadId: home.id,
      draft: false,
      mutations: idleMutations(),
    });
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
  });

  it("starts, continues, and reruns Home conversations with controller-owned request IDs", async () => {
    const started = homeThread("home-started");
    const fork = homeThread("home-fork");
    const api = client({
      start: vi.fn(async () => startResource(started)),
      startTurn: vi.fn(async () => turnStart(started.id, "request-home-turn")),
      rerun: vi.fn(async () => startResource(fork)),
    });
    const store = activeStore();
    const controller = new HomeChannelController(api, store, requestId);

    await controller.start({ thread: {}, turn: turnRequest });
    await controller.startTurn(started.id, turnRequest);
    await controller.rerun(started.id, "item-1", "替换");

    expect(api.start).toHaveBeenCalledWith(
      { thread: {}, turn: turnRequest },
      "request-home-start",
    );
    expect(api.startTurn).toHaveBeenCalledWith(
      started.id,
      turnRequest,
      "request-home-turn",
    );
    expect(api.rerun).toHaveBeenCalledWith(
      started.id,
      "item-1",
      "替换",
      "request-home-rerun",
    );
    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: [fork.id, started.id],
      selectedThreadId: fork.id,
      draft: false,
      mutations: idleMutations(),
    });
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
  });

  it("keeps side conversations outside Home history and uses side Turn routing", async () => {
    const main = homeThread("home-main");
    const side = homeThread("home-side");
    const api = client({
      startSideConversation: vi.fn(async () => startResource(side)),
      startSideTurn: vi.fn(async () => turnStart(side.id, "request-home-side-turn")),
    });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: [main.id],
          selectedThreadId: main.id,
          draft: false,
        },
      },
    }));
    const controller = new HomeChannelController(api, store, requestId);

    await controller.startSideConversation(main.id, { thread: {}, turn: turnRequest });
    await controller.startSideTurn(side.id, turnRequest);

    expect(store.getState().threads[side.id]).toEqual(side);
    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: [main.id],
      selectedThreadId: main.id,
      draft: false,
    });
    expect(api.startSideTurn).toHaveBeenCalledWith(
      side.id,
      turnRequest,
      "request-home-side-turn",
    );
  });

  it("steers an active Turn and falls back through startTurn only for turn_no_active", async () => {
    const steerTurn = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new LocalApiError(409, {
        code: "turn_no_active",
        message: "No active Turn.",
      }))
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "runtime_unavailable",
        message: "Runtime unavailable.",
      }));
    const startTurn = vi.fn(async () => turnStart("home-1", "request-home-turn"));
    const controller = new HomeChannelController(
      client({ steerTurn, startTurn }),
      activeStore(),
      requestId,
    );

    await controller.guideTurn("home-1", "turn-1", turnRequest);
    await controller.guideTurn("home-1", "turn-1", turnRequest);
    await expect(controller.guideTurn("home-1", "turn-1", turnRequest))
      .rejects.toMatchObject({ code: "runtime_unavailable" });

    expect(steerTurn).toHaveBeenCalledWith(
      "home-1",
      "turn-1",
      { prompt: "继续" },
      "request-home-steer",
    );
    expect(startTurn).toHaveBeenCalledOnce();
    expect(startTurn).toHaveBeenCalledWith(
      "home-1",
      turnRequest,
      "request-home-turn",
    );
  });

  it("does not let an older guide failure overwrite a newer successful start", async () => {
    const pendingGuide = deferred<void>();
    const api = client({
      steerTurn: vi.fn(() => pendingGuide.promise),
      startTurn: vi.fn(async () => turnStart("home-1", "request-home-turn")),
    });
    const store = activeStore();
    const controller = new HomeChannelController(api, store, requestId);

    const guide = controller.guideTurn("home-1", "turn-1", turnRequest);
    await controller.startTurn("home-1", turnRequest);
    pendingGuide.reject(diagnosticFailure("stale_guide_failed", "Stale guide failed."));
    await expect(guide).rejects.toMatchObject({ code: "stale_guide_failed" });

    expect(store.getState().selectedChannel.home.mutationFailures.starting).toBeNull();
    expect(store.getState().selectedChannel.home.mutations.starting).toBe(false);
  });

  it("retains a mutation failure while retrying and clears it only on success", async () => {
    const pendingRename = deferred<{ thread: ThreadResource; createdAtMs: number; updatedAtMs: number }>();
    const renameFailure = diagnosticFailure("home_rename_failed_once", "Rename failed once.");
    const original = homeThread("home-1");
    const renamed = homeThread("home-1", "新名称");
    const rename = vi.fn()
      .mockRejectedValueOnce(renameFailure)
      .mockReturnValueOnce(pendingRename.promise);
    const store = activeStore();
    const controller = new HomeChannelController(client({ rename }), store, requestId);

    await expect(controller.rename(original.id, "新名称")).rejects.toBe(renameFailure);
    const retry = controller.rename(original.id, "新名称");
    expect(store.getState().selectedChannel.home.mutationFailures.renaming?.code)
      .toBe("home_rename_failed_once");
    pendingRename.resolve({ thread: renamed, createdAtMs: 1, updatedAtMs: 2 });
    await retry;
    expect(store.getState().selectedChannel.home.mutationFailures.renaming).toBeNull();
  });

  it("clears the retained starting failure after a direct guide success", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          mutationFailures: {
            ...state.selectedChannel.home.mutationFailures,
            starting: {
              action: "Retry.",
              code: "home_guide_failed_once",
              diagnostic: null,
              message: "Guide failed once.",
              retryable: true,
              status: 503,
            },
          },
        },
      },
    }));
    const controller = new HomeChannelController(client({
      steerTurn: vi.fn(async () => undefined),
    }), store, requestId);

    await controller.guideTurn("home-1", "turn-1", turnRequest);

    expect(store.getState().selectedChannel.home.mutationFailures.starting).toBeNull();
  });

  it("reconciles rename and removes only Home state after delete", async () => {
    const original = homeThread("home-1");
    const renamed = homeThread("home-1", "新名称");
    const api = client({
      rename: vi.fn(async () => ({
        thread: renamed,
        createdAtMs: 1,
        updatedAtMs: 3,
      })),
      delete: vi.fn(async () => undefined),
    });
    const store = activeStore();
    store.setState((state) => ({
      threads: { ...state.threads, [original.id]: original },
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: [original.id],
          selectedThreadId: original.id,
          draft: false,
        },
      },
    }));
    const controller = new HomeChannelController(api, store, requestId);

    await controller.rename(original.id, "新名称");
    expect(store.getState().threads[original.id]?.name).toBe("新名称");
    await controller.delete(original.id);

    expect(store.getState().threads[original.id]).toBeUndefined();
    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: [],
      selectedThreadId: null,
      draft: true,
      mutations: idleMutations(),
    });
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
    expect(store.getState().threadOrder).toEqual(["ordinary-thread"]);
  });

  it("keeps visible Home state and exposes a stable mutation error code on failure", async () => {
    const home = homeThread("home-1");
    const store = activeStore();
    store.setState((state) => ({
      threads: { ...state.threads, [home.id]: home },
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: [home.id],
          selectedThreadId: home.id,
          draft: false,
        },
      },
    }));
    const controller = new HomeChannelController(client({
      rename: vi.fn(async () => {
        throw new LocalApiError(503, {
          code: "rename_unavailable",
          message: "Rename unavailable.",
        });
      }),
    }), store, requestId);

    await expect(controller.rename(home.id, "新名称"))
      .rejects.toMatchObject({ code: "rename_unavailable" });

    expect(store.getState().threads[home.id]).toBe(home);
    expect(store.getState().selectedChannel.home).toMatchObject({
      conversationIds: [home.id],
      selectedThreadId: home.id,
      mutations: idleMutations(),
      mutationFailures: {
        ...idleMutationFailures(),
        renaming: expect.objectContaining({ code: "rename_unavailable" }),
      },
    });
  });

  it("drops stale load and mutation responses after account or service changes", async () => {
    const pendingList = deferred<HomeConversationListResource>();
    const pendingStart = deferred<HomeConversationStartResource>();
    const store = activeStore();
    const controller = new HomeChannelController(client({
      list: vi.fn(() => pendingList.promise),
      start: vi.fn(() => pendingStart.promise),
    }), store, requestId);
    const load = controller.load();
    const start = controller.start({ thread: {}, turn: turnRequest });
    store.setState({
      account: {
        ...active,
        user: { id: "account-b", email: "b@example.com", name: "B", role: "user" },
      },
      serviceInstanceId: "service-2",
    });
    pendingList.resolve(listResource([homeThread("stale-list")], "stale-list"));
    pendingStart.resolve(startResource(homeThread("stale-start")));
    await Promise.all([load, start]);

    expect(store.getState().selectedChannel.home.conversationIds).toEqual([]);
    expect(store.getState().threads["stale-list"]).toBeUndefined();
    expect(store.getState().threads["stale-start"]).toBeUndefined();
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
    expect(store.getState().selectedChannel.home.status).not.toBe("loading");
  });

  it("releases the loading status when a resync orphans the load in flight", async () => {
    const pendingList = deferred<HomeConversationListResource>();
    const store = activeStore();
    const controller = new HomeChannelController(client({
      list: vi.fn(() => pendingList.promise),
    }), store, requestId);

    const load = controller.load();
    expect(store.getState().selectedChannel.home.status).toBe("loading");

    // What WorkbenchCommands.hydrate() does on a core resync.
    controller.invalidate();
    pendingList.resolve(listResource([homeThread("stale")], "stale"));
    await load;

    // The Home composer is disabled while this reads "loading", and the load we
    // just orphaned can no longer clear it.
    expect(store.getState().selectedChannel.home.status).toBe("idle");
    expect(store.getState().selectedChannel.home.conversationIds).toEqual([]);
  });

  it("keeps loading when a newer load supersedes the one in flight", async () => {
    const first = deferred<HomeConversationListResource>();
    const second = deferred<HomeConversationListResource>();
    const responses = [first.promise, second.promise];
    const store = activeStore();
    const controller = new HomeChannelController(client({
      list: vi.fn(() => responses.shift()!),
    }), store, requestId);

    const stale = controller.load();
    const fresh = controller.load();
    first.resolve(listResource([homeThread("stale")], "stale"));
    await stale;

    expect(store.getState().selectedChannel.home.status).toBe("loading");

    second.resolve(listResource([homeThread("fresh")], "fresh"));
    await fresh;

    expect(store.getState().selectedChannel.home.status).toBe("ready");
    expect(store.getState().selectedChannel.home.conversationIds).toEqual(["fresh"]);
  });
});

function diagnosticFailure(code: string, message: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message,
    action: "Retry this Home operation.",
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${message} Raw detail.`,
      rawAction: null,
    },
  });
}

function idleMutations() {
  return {
    starting: false,
    selecting: false,
    renaming: false,
    deleting: false,
    rerunning: false,
  };
}

function idleMutationFailures() {
  return {
    starting: null,
    selecting: null,
    renaming: null,
    deleting: null,
    rerunning: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, reject, resolve };
}
