// Core regression: thread selection, hydration and lifecycle mutations.
// Fixture owner/isolation: this file owns local stores, mock clients and deferred reads.
// Trigger: changes to thread lifecycle owner.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/state/commands/ThreadLifecycleCommands.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { describe, expect, it, vi } from "vitest";

import type {
  ThreadResource,
  ThreadStartRequest,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../workbench-store";
import {
  MutationAuthorityChangedError,
  MutationCoordinator,
} from "./mutation-coordinator";
import { ThreadLifecycleCommands } from "./ThreadLifecycleCommands";

describe("ThreadLifecycleCommands", () => {
  it("allows PPT Pro to select its reserved Pro model but rejects an ordinary thread", async () => {
    const store = createWorkbenchStore();
    const proId = "deepseek/deepseek-v4-pro";
    const ppt = { ...resource("ppt", []), threadSource: "catalyst:ppt-pro", model: "deepseek/deepseek-flash" };
    const ordinary = resource("ordinary", []);
    const updateThreadModel = vi.fn(async () => ({ ...ppt, model: proId, reasoningEffort: "max" as const }));
    store.setState({
      threads: { ppt, ordinary },
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-flash",
        modelProviders: [{ id: "deepseek", displayName: "DeepSeek", selectable: true, credentialStatus: "verified", models: [{ id: proId, displayName: "DeepSeek-V4-Pro", reserved: true }] }],
        searchServices: [],
      },
    });
    const commands = new ThreadLifecycleCommands(context({ updateThreadModel }, store), { projectIdForThread: () => null });
    await commands.updateThreadModel("ppt", proId, "max");
    expect(updateThreadModel).toHaveBeenCalledWith("ppt", proId, "max", expect.any(String));
    await expect(commands.updateThreadModel("ordinary", proId, "max")).rejects.toThrow();
    expect(updateThreadModel).toHaveBeenCalledOnce();
  });

  it("starts with an explicitly selected ready model after the default changes", async () => {
    const started = resource("thread-new", []);
    started.model = "qwen/qwen3.8-max";
    const startThread = vi.fn(async () => started);
    const store = createWorkbenchStore();
    store.setState({
      catalogStatus: "ready",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-flash-vision-exp",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "deepseek/deepseek-v4-flash-vision-exp",
              displayName: "Multimodal Flash",
              reserved: false,
            }],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "qwen/qwen3.8-max",
              displayName: "Multimodal Ultra",
              reserved: false,
            }],
          },
        ],
        searchServices: [],
      },
      selectedModelId: "deepseek/deepseek-v4-flash-vision-exp",
    });
    const commands = new ThreadLifecycleCommands(
      context({ startThread }, store),
      { projectIdForThread: () => null },
    );

    await expect(commands.startThread({
      ephemeral: false,
      model: "qwen/qwen3.8-max",
      modelProvider: "catalyst",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "dangerFullAccess",
      reasoningEffort: "high",
      threadSource: "catalyst:quickstart:industry-research-report",
      skills: [],
      initialPlacement: { type: "temporary" },
    })).resolves.toMatchObject({ model: "qwen/qwen3.8-max" });
    expect(startThread).toHaveBeenCalledOnce();
  });

  it("keeps concurrent starts with different models independently committable", async () => {
    const flash = deferred<ThreadResource>();
    const ultra = deferred<ThreadResource>();
    const startThread = vi.fn(
      (request: ThreadStartRequest, _requestId: string) => request.model === FLASH_MODEL
        ? flash.promise
        : ultra.promise,
    );
    const store = readyStartStore();
    const commands = new ThreadLifecycleCommands(
      context({ startThread }, store),
      { projectIdForThread: () => null },
    );

    const flashStart = commands.startThread(
      startRequest(FLASH_MODEL),
      { activate: false },
    );
    const ultraStart = commands.startThread(
      startRequest(ULTRA_MODEL),
      { activate: false },
    );
    ultra.resolve(startedResource("thread-ultra", ULTRA_MODEL));
    flash.resolve(startedResource("thread-flash", FLASH_MODEL));

    await expect(Promise.all([flashStart, ultraStart])).resolves.toMatchObject([
      { id: "thread-flash" },
      { id: "thread-ultra" },
    ]);
    expect(startThread).toHaveBeenCalledTimes(2);
    expect(startThread.mock.calls.map((call) => call[1])).toEqual([
      "thread-1",
      "thread-2",
    ]);
    expect(store.getState().threadOrder).toEqual([
      "thread-flash",
      "thread-ultra",
    ]);
  });

  it("does not coalesce concurrent independent starts with the same configuration", async () => {
    const first = deferred<ThreadResource>();
    const second = deferred<ThreadResource>();
    let invocation = 0;
    const startThread = vi.fn(
      (..._args: Parameters<LocalApiClient["startThread"]>) =>
        [first, second][invocation++]!.promise,
    );
    const store = readyStartStore();
    const commands = new ThreadLifecycleCommands(
      context({ startThread }, store),
      { projectIdForThread: () => null },
    );

    const firstStart = commands.startThread(
      startRequest(FLASH_MODEL),
      { activate: false },
    );
    const secondStart = commands.startThread(
      startRequest(FLASH_MODEL),
      { activate: false },
    );
    first.resolve(startedResource("thread-first", FLASH_MODEL));
    second.resolve(startedResource("thread-second", FLASH_MODEL));

    await expect(Promise.all([firstStart, secondStart])).resolves.toMatchObject([
      { id: "thread-first" },
      { id: "thread-second" },
    ]);
    expect(startThread).toHaveBeenCalledTimes(2);
    expect(startThread.mock.calls.map((call) => call[1])).toEqual([
      "thread-1",
      "thread-2",
    ]);
    expect(store.getState().threadOrder).toEqual([
      "thread-second",
      "thread-first",
    ]);
  });

  it("archives a Thread and removes its active projection", async () => {
    const archiveThread = vi.fn(async () => undefined);
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-1",
      threadOrder: ["thread-1"],
      threads: {
        "thread-1": {
          id: "thread-1",
          name: null,
          preview: "hello",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "",
          turns: [],
        },
      },
    });
    const commands = new ThreadLifecycleCommands(
      context({ archiveThread }, store),
      { projectIdForThread: () => null },
    );

    await commands.archiveThread("thread-1");

    expect(archiveThread).toHaveBeenCalledWith("thread-1", "thread-archive-1");
    expect(store.getState().threads["thread-1"]).toBeUndefined();
    expect(store.getState().activeThreadId).toBeNull();
  });

  it("does not archive locally when authority changes before success", async () => {
    const pending = deferred<void>();
    const store = createWorkbenchStore();
    const thread = {
      id: "thread-1", name: null, preview: "hello", ephemeral: false,
      modelProvider: "catalyst", cwd: "", turns: [],
    };
    store.setState({
      activeThreadId: thread.id,
      threadOrder: [thread.id],
      threads: { [thread.id]: thread },
    });
    const commandContext = context({
      archiveThread: vi.fn(() => pending.promise),
    }, store);
    const commands = new ThreadLifecycleCommands(
      commandContext,
      { projectIdForThread: () => null },
    );

    const request = commands.archiveThread(thread.id);
    commandContext.mutations.invalidateAuthority();
    pending.resolve(undefined);
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().threads[thread.id]).toBe(thread);
    expect(store.getState().activeThreadId).toBe(thread.id);
  });

  it("does not upsert a direct read after authority invalidation", async () => {
    const pending = deferred<ThreadResource>();
    const store = createWorkbenchStore();
    const commandContext = context({
      readThread: vi.fn(() => pending.promise),
    }, store);
    const commands = new ThreadLifecycleCommands(
      commandContext,
      { projectIdForThread: () => null },
    );

    const request = commands.readThread("thread-1");
    commandContext.mutations.invalidateAuthority();
    pending.resolve({
      id: "thread-1", name: null, preview: "stale", ephemeral: false,
      modelProvider: "catalyst", cwd: "", turns: [],
    });
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });
    expect(store.getState().threads["thread-1"]).toBeUndefined();
  });

  it("keeps a late A open loaded without replacing the newer B selection", async () => {
    const pendingA = deferred<ReturnType<typeof page>>();
    const pendingB = deferred<ReturnType<typeof page>>();
    const listedA = resource("thread-a", []);
    const listedB = resource("thread-b", []);
    const loadedA = resource("thread-a", [completedTurn("turn-a")]);
    const loadedB = resource("thread-b", [completedTurn("turn-b")]);
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: listedA.id,
      threads: { [listedA.id]: listedA, [listedB.id]: listedB },
      threadOrder: [listedA.id, listedB.id],
    });
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn((threadId: string) => (
        threadId === listedA.id ? pendingA.promise : pendingB.promise
      )),
    }, store), { projectIdForThread: () => null });

    const openingA = commands.openThread(listedA.id);
    commands.selectThread(listedB.id);
    const openingB = commands.openThread(listedB.id);
    pendingB.resolve(page(loadedB));
    await openingB;
    pendingA.resolve(page(loadedA));
    await expect(openingA).rejects.toBeInstanceOf(MutationAuthorityChangedError);

    expect(store.getState().activeThreadId).toBe(listedB.id);
    expect(store.getState().threads[listedA.id].turns).toEqual([]);
    expect(store.getState().threads[listedB.id].turns).toEqual(loadedB.turns);
  });

  it("publishes an open failure as conversation hydration failure", async () => {
    const failure = new Error("read unavailable");
    const store = createWorkbenchStore();
    const listed = resource("thread-1", []);
    store.setState({
      activeThreadId: listed.id,
      threads: { [listed.id]: listed },
      threadOrder: [listed.id],
    });
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn(async () => { throw failure; }),
    }, store), { projectIdForThread: () => null });

    await expect(commands.openThread(listed.id)).rejects.toBe(failure);

    expect(store.getState().failure?.code).toBe("thread_hydration_failed");
  });

  it("clears a failed history read when selecting a healthy conversation and retries on return", async () => {
    const missing = resource("missing-directory", []);
    const healthy = resource("healthy-directory", []);
    const failure = new LocalApiError(502, {
      code: "runtime_request_failed",
      message: "Failed to initialize session: No such file or directory",
      action: "Retry",
    });
    const readThreadHistory = vi.fn(async (id: string) => {
      if (id === missing.id) throw failure;
      return page(healthy);
    });
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: missing.id, threads: {
      [missing.id]: missing, [healthy.id]: healthy,
    } });
    const commands = new ThreadLifecycleCommands(context({ readThreadHistory }, store), {
      projectIdForThread: () => null,
    });

    await expect(commands.openThread(missing.id)).rejects.toBe(failure);
    expect(store.getState().failure?.code).toBe("runtime_request_failed");
    commands.selectThread(healthy.id);
    expect(store.getState().failure).toBeNull();
    await commands.openThread(healthy.id);
    expect(store.getState().failure).toBeNull();

    commands.selectThread(missing.id);
    await expect(commands.openThread(missing.id)).rejects.toBe(failure);
    expect(store.getState().failure?.code).toBe("runtime_request_failed");
    expect(readThreadHistory.mock.calls.map(([id]) => id)).toEqual([
      missing.id, healthy.id, missing.id,
    ]);
  });

  it("keeps a late background hydration failure out of the selected conversation", async () => {
    const other = resource("other", []);
    const active = resource("active", []);
    const pending = deferred<ReturnType<typeof page>>();
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: other.id, threads: { other, active } });
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn(() => pending.promise),
    }, store), { projectIdForThread: () => null });
    const operation = commands.scheduleHydration(other.id, commands.beginHydration(other.id));
    commands.selectThread(active.id);
    const unrelated = {
      code: "service_unavailable", message: "Connection lost", action: "Reconnect",
      status: 503, retryable: true, diagnostic: null,
    };
    store.setState({ failure: unrelated });
    pending.reject(new Error("background history unavailable"));
    await operation;

    expect(store.getState().activeThreadId).toBe(active.id);
    expect(store.getState().failure).toBe(unrelated);
    commands.invalidateOpenAuthority();
    expect(store.getState().failure).toBe(unrelated);
  });

  it("clears a visible history failure when leaving for a draft", async () => {
    const thread = resource("failed", []);
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: thread.id, threads: { [thread.id]: thread } });
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn(async () => { throw new Error("history unavailable"); }),
    }, store), { projectIdForThread: () => null });
    await expect(commands.openThread(thread.id)).rejects.toThrow("history unavailable");
    commands.invalidateOpenAuthority();
    expect(store.getState().failure).toBeNull();
  });

  it.each([false, true])("only surfaces background failures while their navigation is current (draft: %s)", async (leaveForDraft) => {
    const thread = resource("thread", []);
    const pending = deferred<ReturnType<typeof page>>();
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: thread.id, threads: { [thread.id]: thread } });
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn(() => pending.promise),
    }, store), { projectIdForThread: () => null });
    const operation = commands.scheduleHydration(thread.id, commands.beginHydration(thread.id));
    // Draft navigation keeps the previous activeThreadId in the store.
    if (leaveForDraft) commands.invalidateOpenAuthority();
    pending.reject(new Error("history unavailable"));
    await operation;
    if (leaveForDraft) expect(store.getState().failure).toBeNull();
    else expect(store.getState().failure?.code).toBe("thread_hydration_failed");
  });

  it("keeps per-thread hydration usable when metadata is unavailable", async () => {
    const loaded = resource("thread-1", [completedTurn("turn-1")]);
    const placement = {
      threadId: loaded.id,
      target: { type: "temporary" as const },
      revision: 0,
      updatedAt: 1,
    };
    const store = createWorkbenchStore();
    const commands = new ThreadLifecycleCommands(context({
      readThreadHistory: vi.fn(async () => page(loaded)),
      listThreadMetadata: vi.fn(async () => {
        throw new Error("metadata unavailable");
      }),
      readPlacement: vi.fn(async () => placement),
    }, store), { projectIdForThread: () => null });

    const token = commands.beginHydration(loaded.id);
    await commands.scheduleHydration(loaded.id, token);

    expect(store.getState().threads[loaded.id]).toBe(loaded);
    expect(store.getState().placements[loaded.id]).toBe(placement);
    expect(store.getState().failure).toBeNull();
  });

  it("prepends unique older turns and keeps a cursor failure scoped to the thread", async () => {
    const latest = resource("thread-1", [completedTurn("turn-2")]);
    const readThreadHistory = vi.fn()
      .mockResolvedValueOnce(page(latest, "cursor-1"))
      .mockResolvedValueOnce(page(resource("thread-1", [
        completedTurn("turn-1"),
        completedTurn("turn-2"),
      ]), "cursor-2"))
      .mockRejectedValueOnce(new LocalApiError(409, {
        code: "thread_history_cursor_invalid",
        message: "expired",
      }));
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: latest.id, threads: { [latest.id]: latest } });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    await commands.openThread(latest.id);
    await commands.loadOlderThreadHistory(latest.id);
    expect(store.getState().threads[latest.id].turns.map((turn) => turn.id))
      .toEqual(["turn-1", "turn-2"]);

    await commands.loadOlderThreadHistory(latest.id);
    expect(store.getState().threads[latest.id].turns.map((turn) => turn.id))
      .toEqual(["turn-1", "turn-2"]);
    expect(store.getState().threadHistoryByThread[latest.id]).toMatchObject({
      nextCursor: null,
      loadingOlder: false,
      failure: { code: "thread_history_cursor_invalid" },
    });
  });

  it.each(["success", "failure"] as const)(
    "releases only its own load-older owner after a late selection %s",
    async (outcome) => {
      const latest = resource("thread-a", [completedTurn("turn-2")]);
      const other = resource("thread-b", []);
      const older = deferred<ReturnType<typeof page>>();
      const readThreadHistory = vi.fn()
        .mockResolvedValueOnce(page(latest, "cursor-1"))
        .mockImplementationOnce(() => older.promise);
      const store = createWorkbenchStore();
      store.setState({
        activeThreadId: latest.id,
        threads: { [latest.id]: latest, [other.id]: other },
        threadOrder: [latest.id, other.id],
      });
      const commands = new ThreadLifecycleCommands(
        context({ readThreadHistory }, store),
        { projectIdForThread: () => null },
      );
      await commands.openThread(latest.id);

      const loading = commands.loadOlderThreadHistory(latest.id);
      commands.selectThread(other.id);
      if (outcome === "success") {
        older.resolve(page(resource(latest.id, [completedTurn("turn-1")]), null));
      } else {
        older.reject(new Error("late failure"));
      }
      await loading;

      expect(store.getState().threads[latest.id].turns.map((turn) => turn.id))
        .toEqual(["turn-2"]);
      expect(store.getState().threadHistoryByThread[latest.id]).toMatchObject({
        nextCursor: "cursor-1",
        loadingOlder: false,
        failure: null,
      });
    },
  );

  it("deduplicates a terminal history refresh without activating the thread", async () => {
    const running = resource("thread-a", [{
      id: "turn-1", state: "inProgress", items: [],
    }]);
    const completed = resource("thread-a", [completedTurn("turn-1")]);
    const other = resource("thread-b", []);
    const pending = deferred<ReturnType<typeof page>>();
    const readThreadHistory = vi.fn(() => pending.promise);
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: other.id,
      threads: { [running.id]: running, [other.id]: other },
      threadOrder: [running.id, other.id],
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    commands.refreshMissingTerminalTurn(running.id, "turn-1", running);
    commands.refreshMissingTerminalTurn(running.id, "turn-1", running);
    expect(readThreadHistory).toHaveBeenCalledOnce();
    pending.resolve(page(completed));
    await pending.promise;
    await Promise.resolve();

    expect(store.getState().activeThreadId).toBe(other.id);
    expect(store.getState().threads[running.id].turns[0].state).toBe("completed");
  });

  it("coalesces repeated opens while the same Thread history read is in flight", async () => {
    const pending = deferred<ReturnType<typeof page>>();
    const readThreadHistory = vi.fn(() => pending.promise);
    const store = createWorkbenchStore();
    const thread = {
      id: "thread-1", name: null, preview: "hello", ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    };
    store.setState({
      activeThreadId: thread.id,
      threadOrder: [thread.id],
      threads: { [thread.id]: thread },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    const first = commands.openThread(thread.id);
    const second = commands.openThread(thread.id);

    expect(readThreadHistory).toHaveBeenCalledTimes(1);
    pending.resolve(page(thread));
    await expect(Promise.all([first, second])).resolves.toEqual([thread, thread]);
  });

  it("reuses an already loaded first history page when returning to a Thread", async () => {
    const loaded = resource("thread-1", [completedTurn("turn-1")]);
    const another = resource("another-thread", []);
    const readThreadHistory = vi.fn(async () => page(loaded, "older-cursor"));
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "another-thread",
      threadOrder: [loaded.id, another.id],
      threads: { [loaded.id]: loaded, [another.id]: another },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    await commands.openThread(loaded.id);
    commands.selectThread("another-thread");
    await commands.openThread(loaded.id);

    expect(readThreadHistory).toHaveBeenCalledOnce();
    expect(store.getState().activeThreadId).toBe(loaded.id);
    expect(store.getState().threadHistoryByThread[loaded.id]).toMatchObject({
      nextCursor: "older-cursor",
    });
  });

  it("does not reactivate an older Thread when its open settles last", async () => {
    const first = deferred<ReturnType<typeof page>>();
    const second = deferred<ReturnType<typeof page>>();
    const thread = (id: string) => ({
      id, name: null, preview: id, ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    });
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "first",
      threadOrder: ["first", "second"],
      threads: { first: thread("first"), second: thread("second") },
    });
    const commands = new ThreadLifecycleCommands(
      context({
        readThreadHistory: vi.fn((threadId: string) => (
          threadId === "first" ? first.promise : second.promise
        )),
      }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread("first");
    commands.selectThread("second");
    const secondOpen = commands.openThread("second");
    second.resolve(page(thread("second")));
    await secondOpen;
    first.resolve(page(thread("first")));
    await expect(firstOpen).rejects.toBeInstanceOf(MutationAuthorityChangedError);

    expect(store.getState().activeThreadId).toBe("second");
  });

  it("does not publish a stale open failure after selecting another Thread", async () => {
    const pending = deferred<ReturnType<typeof page>>();
    const thread = (id: string) => ({
      id, name: null, preview: id, ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    });
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "first",
      threadOrder: ["first", "second"],
      threads: { first: thread("first"), second: thread("second") },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory: vi.fn(() => pending.promise) }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread("first");
    commands.selectThread("second");
    pending.reject(new Error("late history failure"));

    await expect(firstOpen).rejects.toBeInstanceOf(MutationAuthorityChangedError);
    expect(store.getState().failure).toBeNull();
    expect(store.getState().activeThreadId).toBe("second");
  });

  it("does not publish a stale open failure after entering New Task", async () => {
    const pending = deferred<ReturnType<typeof page>>();
    const thread = {
      id: "first", name: null, preview: "first", ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    };
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: thread.id,
      threadOrder: [thread.id],
      threads: { [thread.id]: thread },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory: vi.fn(() => pending.promise) }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread(thread.id);
    commands.invalidateOpenAuthority();
    pending.reject(new Error("late history failure"));

    await expect(firstOpen).rejects.toBeInstanceOf(MutationAuthorityChangedError);
    expect(store.getState().failure).toBeNull();
  });

  it("does not replace the New Task model when an old open succeeds late", async () => {
    const pending = deferred<ReturnType<typeof page>>();
    const thread = {
      id: "first", name: null, preview: "first", ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    };
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: thread.id,
      catalogStatus: "ready",
      providerCatalog: catalog("provider", ["old", "draft"]),
      selectedModelId: "provider/old",
      threadOrder: [thread.id],
      threads: { [thread.id]: thread },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory: vi.fn(() => pending.promise) }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread(thread.id);
    commands.invalidateOpenAuthority();
    store.setState({ selectedModelId: "provider/draft" });
    pending.resolve(page({ ...thread, model: "provider/old" }));

    await expect(firstOpen).rejects.toBeInstanceOf(MutationAuthorityChangedError);
    expect(store.getState().selectedModelId).toBe("provider/draft");
  });

  it("keeps one history request when navigation returns A to B to A", async () => {
    const pending = deferred<ReturnType<typeof page>>();
    const thread = (id: string) => ({
      id, name: null, preview: id, ephemeral: false as const,
      modelProvider: "catalyst", cwd: "", turns: [] as [],
    });
    const readThreadHistory = vi.fn(() => pending.promise);
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "first",
      threadOrder: ["first", "second"],
      threads: { first: thread("first"), second: thread("second") },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread("first");
    commands.selectThread("second");
    commands.selectThread("first");
    const returnedOpen = commands.openThread("first");

    expect(readThreadHistory).toHaveBeenCalledTimes(1);
    pending.resolve(page(thread("first")));
    await expect(Promise.all([firstOpen, returnedOpen])).resolves.toEqual([
      thread("first"),
      thread("first"),
    ]);
  });

  it("keeps one retired-model migration request when navigation returns to the Thread", async () => {
    const pending = deferred<{
      id: string; name: null; preview: string; ephemeral: false;
      modelProvider: string; model: string; cwd: string; turns: [];
    }>();
    const thread = (id: string, model: string) => ({
      id, name: null, preview: id, ephemeral: false as const,
      modelProvider: "catalyst", model, cwd: "", turns: [] as [],
    });
    const first = thread("first", "retired/model");
    const second = thread("second", "qwen/qwen3.7-plus");
    const readThreadHistory = vi.fn(async () => page(first));
    const updateThreadModel = vi.fn(
      (..._args: Parameters<LocalApiClient["updateThreadModel"]>) => pending.promise,
    );
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: first.id,
      catalogStatus: "ready",
      providerCatalog: catalog("qwen", ["qwen3.7-plus"]),
      selectedModelId: "qwen/qwen3.7-plus",
      threadOrder: [first.id, second.id],
      threads: { [first.id]: first, [second.id]: second },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory, updateThreadModel }, store),
      { projectIdForThread: () => null },
    );

    const firstOpen = commands.openThread(first.id);
    await vi.waitFor(() => expect(updateThreadModel).toHaveBeenCalledOnce());
    commands.selectThread(second.id);
    commands.selectThread(first.id);
    const returnedOpen = commands.openThread(first.id);

    expect(readThreadHistory).toHaveBeenCalledTimes(1);
    expect(updateThreadModel).toHaveBeenCalledTimes(1);
    expect(updateThreadModel.mock.calls[0]?.[1]).toBe("qwen/qwen3.7-plus");
    expect(updateThreadModel.mock.calls[0]?.[3]).toBe("thread-model-1");
    const migrated = thread(first.id, "qwen/qwen3.7-plus");
    pending.resolve(migrated);
    await expect(Promise.all([firstOpen, returnedOpen])).resolves.toEqual([
      migrated,
      migrated,
    ]);
  });

  it("migrates a retired model on the reopen that first sees a ready catalog", async () => {
    const retired = resource("thread-1", []);
    const migrated = { ...retired, model: "qwen/qwen3.7-plus" };
    const readThreadHistory = vi.fn(async () => page(retired));
    const updateThreadModel = vi.fn(
      async (..._args: Parameters<LocalApiClient["updateThreadModel"]>) => migrated,
    );
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: retired.id,
      threadOrder: [retired.id],
      threads: { [retired.id]: retired },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory, updateThreadModel }, store),
      { projectIdForThread: () => null },
    );

    // The catalog is still loading, so the first open cannot migrate anything.
    await expect(commands.openThread(retired.id)).resolves.toEqual(retired);
    expect(updateThreadModel).not.toHaveBeenCalled();

    store.setState({
      catalogStatus: "ready",
      providerCatalog: catalog("qwen", ["qwen3.7-plus"]),
      selectedModelId: "qwen/qwen3.7-plus",
    });
    await expect(commands.openThread(retired.id)).resolves.toEqual(migrated);

    expect(readThreadHistory).toHaveBeenCalledOnce();
    expect(updateThreadModel).toHaveBeenCalledOnce();
    expect(updateThreadModel.mock.calls[0]?.[1]).toBe("qwen/qwen3.7-plus");
  });

  it("clears a stale earlier-history failure when the Thread is reopened", async () => {
    const loaded = resource("thread-1", [completedTurn("turn-1")]);
    const readThreadHistory = vi.fn(async () => page(loaded, "older-cursor"));
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: loaded.id,
      threadOrder: [loaded.id],
      threads: { [loaded.id]: loaded },
    });
    const commands = new ThreadLifecycleCommands(
      context({ readThreadHistory }, store),
      { projectIdForThread: () => null },
    );

    await commands.openThread(loaded.id);
    store.setState((state) => ({
      threadHistoryByThread: {
        ...state.threadHistoryByThread,
        [loaded.id]: {
          ...state.threadHistoryByThread[loaded.id]!,
          failure: {
            status: null,
            code: "thread_history_load_failed",
            message: "Earlier conversation history could not be loaded.",
            action: "Retry loading earlier messages.",
            retryable: true,
            diagnostic: null,
          },
        },
      },
    }));
    await commands.openThread(loaded.id);

    expect(readThreadHistory).toHaveBeenCalledOnce();
    expect(store.getState().threadHistoryByThread[loaded.id]).toMatchObject({
      failure: null,
      nextCursor: "older-cursor",
    });
  });
});

function context(
  overrides: Partial<LocalApiClient>,
  store = createWorkbenchStore(),
) {
  let sequence = 0;
  const requestId = (prefix: string) => `${prefix}-${++sequence}`;
  return {
    client: overrides as LocalApiClient,
    mutations: new MutationCoordinator(store, requestId),
    requestId,
    store,
  };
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

function resource(
  id: string,
  turns: ThreadResource["turns"],
): ThreadResource {
  return {
    id,
    name: null,
    preview: id,
    ephemeral: false,
    modelProvider: "catalyst",
    model: "deepseek/deepseek-v4-pro",
    cwd: "",
    turns,
  };
}

function page(thread: ThreadResource, nextCursor: string | null = null) {
  return {
    representation: "history.v1" as const,
    thread,
    nextCursor,
    activeTurnId: [...thread.turns].reverse()
      .find((turn) => turn.state === "inProgress")?.id ?? null,
  };
}

function completedTurn(id: string): ThreadResource["turns"][number] {
  return { id, items: [], state: "completed" };
}

const FLASH_MODEL = "deepseek/deepseek-v4-flash-vision-exp";
const ULTRA_MODEL = "qwen/qwen3.8-max";

function readyStartStore() {
  const store = createWorkbenchStore();
  store.setState({
    catalogStatus: "ready",
    providerCatalog: {
      defaultModel: FLASH_MODEL,
      modelProviders: [
        {
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: FLASH_MODEL,
            displayName: "Multimodal Flash",
            reserved: false,
          }],
        },
        {
          id: "qwen",
          displayName: "Qwen",
          selectable: true,
          credentialStatus: "verified",
          models: [{
            id: ULTRA_MODEL,
            displayName: "Multimodal Ultra",
            reserved: false,
          }],
        },
      ],
      searchServices: [],
    },
    selectedModelId: FLASH_MODEL,
  });
  return store;
}

function startRequest(model: string): ThreadStartRequest {
  return {
    ephemeral: false,
    model,
    modelProvider: "catalyst",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: "dangerFullAccess",
    reasoningEffort: "high",
    threadSource: "catalyst:quickstart:industry-research-report",
    skills: [],
    initialPlacement: { type: "temporary" },
  };
}

function startedResource(id: string, model: string): ThreadResource {
  return { ...resource(id, []), model };
}

function catalog(providerId: string, models: string[]) {
  return {
    defaultModel: `${providerId}/${models[0]}`,
    modelProviders: [{
      id: providerId,
      displayName: providerId,
      selectable: true,
      credentialStatus: "verified" as const,
      models: models.map((model) => ({
        id: `${providerId}/${model}`,
        displayName: model,
        reserved: false,
      })),
    }],
    searchServices: [],
  };
}
