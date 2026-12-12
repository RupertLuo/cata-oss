// Core regression: turn admission, interruption and current-generation mutation results.
// Fixture owner/isolation: this file owns local stores, mock clients and controlled responses.
// Trigger: changes to turn command owner.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/state/commands/TurnCommands.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../workbench-store";
import { MutationCoordinator } from "./mutation-coordinator";
import { TurnCommands } from "./TurnCommands";

describe("TurnCommands", () => {
  afterEach(() => vi.useRealTimers());
  it("rejects a new turn while that thread is changing primary workspace", async () => {
    const startTurn = vi.fn();
    const store = createWorkbenchStore();
    store.setState({ placementMovingThreadIds: { "thread-1": true } });
    const commands = new TurnCommands({
      client: { startTurn } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, vi.fn(() => "request-1")),
      requestId: vi.fn(() => "request-1"),
      store,
    }, {
      upsertThread: vi.fn(),
    });

    await expect(commands.startTurn("thread-1", { prompt: "hello" }))
      .rejects.toMatchObject({ status: 409, code: "placement_move_pending" });
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("projects accepted turn attachments before runtime events arrive", async () => {
    const store = createWorkbenchStore();
    store.setState({
      threads: {
        "thread-1": {
          id: "thread-1",
          name: null,
          preview: "",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "",
          turns: [],
        },
      },
    });
    const input = {
      clientRequestId: "request-1",
      attachments: [{ name: "chart.png", path: "/tmp/chart.png", kind: "image" as const }],
    };
    const startTurn = vi.fn(async () => ({
      clientRequestId: "request-1",
      threadId: "thread-1",
      turnId: "turn-1",
      presentation: { visibleSkills: [], selectedSkills: [] },
      input,
    }));
    const commands = new TurnCommands({
      client: { startTurn } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });

    await commands.startTurn("thread-1", {
      prompt: "describe the image",
      attachments: input.attachments,
    });

    expect(store.getState().threads["thread-1"]?.turns).toEqual([{
      id: "turn-1",
      state: "inProgress",
      items: [],
      input,
    }]);
  });

  it("deduplicates concurrent compaction for one Thread", async () => {
    const pending = deferred<void>();
    const compactThread = vi.fn(() => pending.promise);
    const store = createWorkbenchStore();
    let sequence = 0;
    const requestId = (prefix: string) => `${prefix}-${++sequence}`;
    const commands = new TurnCommands({
      client: { compactThread } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, requestId),
      requestId,
      store,
    }, {
      upsertThread: vi.fn(),
    });

    const first = commands.compactThread("thread-1");
    const second = commands.compactThread("thread-1");

    expect(second).toBe(first);
    expect(compactThread).toHaveBeenCalledOnce();
    expect(store.getState().compactingThreadIds["thread-1"]).toBe(true);
    pending.resolve(undefined);
    await first;
  });

  it("does not let an invalidated compaction clear a newer same-thread owner", async () => {
    const older = deferred<void>();
    const newer = deferred<void>();
    const compactThread = vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const store = createWorkbenchStore();
    const mutations = new MutationCoordinator(store, () => "compact-request");
    const commands = new TurnCommands({
      client: { compactThread } as unknown as LocalApiClient,
      mutations,
      requestId: () => "compact-request",
      store,
    }, { upsertThread: vi.fn() });

    const oldOperation = commands.compactThread("thread-1");
    commands.invalidate();
    mutations.invalidateAuthority();
    const newOperation = commands.compactThread("thread-1");
    older.resolve(undefined);
    await expect(oldOperation).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(commands.compactThread("thread-1")).toBe(newOperation);
    expect(store.getState().compactingThreadIds["thread-1"]).toBe(true);
    newer.resolve(undefined);
    await newOperation;
  });

  it("does not let an invalidated prewarm delete a newer same-scope owner", async () => {
    const older = deferred<void>();
    const newer = deferred<void>();
    const prewarmCapabilities = vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const store = createWorkbenchStore();
    const mutations = new MutationCoordinator(store, () => "prewarm-request");
    const commands = new TurnCommands({
      client: { prewarmCapabilities } as unknown as LocalApiClient,
      mutations,
      requestId: () => "prewarm-request",
      store,
    }, { upsertThread: vi.fn() });
    const skills = [{ id: "skill", version: "1" }];

    const oldOperation = commands.prewarmCapabilities(skills);
    commands.invalidate();
    mutations.invalidateAuthority();
    const newOperation = commands.prewarmCapabilities(skills);
    older.resolve(undefined);
    await expect(oldOperation).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(commands.prewarmCapabilities(skills)).toBe(newOperation);
    newer.resolve(undefined);
    await newOperation;
  });

  it("does not project an interrupt that succeeds after authority invalidation", async () => {
    const pending = deferred<void>();
    const store = createWorkbenchStore();
    store.setState({
      threads: {
        "thread-1": {
          id: "thread-1", name: null, preview: "active", ephemeral: false,
          modelProvider: "catalyst", cwd: "", turns: [{
            id: "turn-1", state: "inProgress", items: [],
          }],
        },
      },
    });
    const mutations = new MutationCoordinator(store, () => "interrupt-1");
    const commands = new TurnCommands({
      client: { interruptTurn: vi.fn(() => pending.promise) } as unknown as LocalApiClient,
      mutations,
      requestId: () => "interrupt-1",
      store,
    }, { upsertThread: vi.fn() });

    const request = commands.interruptTurn("thread-1", "turn-1");
    mutations.invalidateAuthority();
    pending.resolve(undefined);
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().threads["thread-1"].turns[0].state)
      .toBe("inProgress");
  });

  it("does not upsert a turn_no_active confirmation read after invalidation", async () => {
    const pendingRead = deferred<ReturnType<typeof historyPage>>();
    const store = createWorkbenchStore();
    const mutations = new MutationCoordinator(store, () => "request-1");
    const upsertThread = vi.fn();
    const readThreadHistory = vi.fn(() => pendingRead.promise);
    const commands = new TurnCommands({
      client: {
        interruptTurn: vi.fn(async () => {
          throw new LocalApiError(409, {
            code: "turn_no_active",
            message: "No active turn.",
          });
        }),
        readThreadHistory,
      } as unknown as LocalApiClient,
      mutations,
      requestId: () => "request-1",
      store,
    }, { upsertThread });

    const operation = commands.interruptTurn("thread-1", "turn-1");
    await vi.waitFor(() => expect(readThreadHistory).toHaveBeenCalledOnce());
    commands.invalidate();
    mutations.invalidateAuthority();
    pendingRead.resolve(historyPage(activeThread()));

    await expect(operation).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });
    expect(upsertThread).not.toHaveBeenCalled();
  });

  it("does not publish turn_no_active while the caller falls back to a new Turn", async () => {
    const store = createWorkbenchStore();
    const requestId = vi.fn()
      .mockReturnValueOnce("steer-1")
      .mockReturnValueOnce("steer-2");
    const failure = new LocalApiError(409, {
      code: "turn_no_active",
      message: "The Turn already completed.",
    });
    const steerTurn = vi.fn<LocalApiClient["steerTurn"]>(async () => { throw failure; });
    const commands = new TurnCommands({
      client: { steerTurn } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, requestId),
      requestId,
      store,
    }, { upsertThread: vi.fn() });
    const fallback = { prompt: "done?", explicitSkills: [], externalCapabilities: [] };

    await expect(commands.steerTurn(
      "thread-1", "turn-1", { prompt: "done?" }, fallback,
    )).rejects.toBe(failure);
    await expect(commands.steerTurn(
      "thread-1", "turn-1", { prompt: "done?" }, fallback,
    )).rejects.toBe(failure);

    expect(store.getState().failure).toBeNull();
    expect(steerTurn.mock.calls.map((call) => call[3])).toEqual([
      "steer-1",
      "steer-2",
    ]);
  });

  it("starts a new Turn when guided input reaches a completed Turn", async () => {
    const store = createWorkbenchStore();
    const failure = new LocalApiError(409, {
      code: "turn_no_active",
      message: "The Turn already completed.",
    });
    const startTurn = vi.fn(async () => turnStart());
    const commands = new TurnCommands({
      client: {
        startTurn,
        steerTurn: vi.fn(async () => { throw failure; }),
      } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, (() => {
        let sequence = 0;
        return (prefix: string) => `${prefix}-${++sequence}`;
      })()),
      requestId: () => "unused",
      store,
    }, { upsertThread: vi.fn() });
    const replacement = {
      prompt: "done?",
      explicitSkills: [],
      externalCapabilities: [],
    };

    await expect(commands.guideTurn("thread-1", "turn-1", replacement))
      .resolves.toBeUndefined();

    expect(startTurn).toHaveBeenCalledWith(
      "thread-1",
      replacement,
      expect.any(String),
    );
    expect(store.getState().failure).toBeNull();
  });

  it("keeps confirming a completed final message until the Turn becomes terminal", async () => {
    vi.useFakeTimers();
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-1",
      threads: { "thread-1": activeThread() },
    });
    const upsertThread = vi.fn();
    const readThreadHistory = vi.fn()
      .mockResolvedValueOnce(historyPage(activeThread()))
      .mockResolvedValueOnce(historyPage(completedThread()));
    const commands = new TurnCommands({
      client: { readThreadHistory } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread });

    commands.reactToTurnLifecycle(activeThread());
    await vi.advanceTimersByTimeAsync(500);
    expect(readThreadHistory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);

    expect(readThreadHistory).toHaveBeenCalledTimes(2);
    expect(upsertThread).toHaveBeenLastCalledWith(completedThread(), false);
  });

  it("does not overwrite a completed Turn with an older confirmation read", async () => {
    vi.useFakeTimers();
    const pending = deferred<ReturnType<typeof historyPage>>();
    const store = createWorkbenchStore();
    store.setState({
      activeThreadId: "thread-1",
      threads: { "thread-1": activeThread() },
    });
    const upsertThread = vi.fn();
    const commands = new TurnCommands({
      client: {
        readThreadHistory: vi.fn(() => pending.promise),
      } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread });

    commands.reactToTurnLifecycle(activeThread());
    await vi.advanceTimersByTimeAsync(100);
    store.setState({
      threads: { "thread-1": completedThread() },
    });
    pending.resolve(historyPage(activeThread()));
    await Promise.resolve();
    await Promise.resolve();

    expect(upsertThread).not.toHaveBeenCalled();
    expect(store.getState().threads["thread-1"].turns[0].state).toBe("completed");
  });

  it("does not resurrect an old pending steer after invalidation", async () => {
    const olderStart = deferred<ReturnType<typeof turnStart>>();
    const newerStart = deferred<ReturnType<typeof turnStart>>();
    const startTurn = vi.fn()
      .mockReturnValueOnce(olderStart.promise)
      .mockReturnValueOnce(newerStart.promise)
      .mockResolvedValue(turnStart());
    const store = createWorkbenchStore();
    const mutations = new MutationCoordinator(store, () => "request-1");
    const commands = new TurnCommands({
      client: {
        interruptTurn: vi.fn(async () => undefined),
        startTurn,
        steerTurn: vi.fn(async () => undefined),
      } as unknown as LocalApiClient,
      mutations,
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });
    const fallback = (prompt: string) => ({
      prompt, explicitSkills: [], externalCapabilities: [],
    });

    await commands.steerTurn(
      "thread-1", "turn-1", { prompt: "old prompt" }, fallback("old prompt"),
    );
    await commands.interruptTurn("thread-1", "turn-1");
    commands.reactToTurnLifecycle(interruptedThread());
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1));

    commands.invalidate();
    mutations.invalidateAuthority();
    await commands.steerTurn(
      "thread-1", "turn-1", { prompt: "new prompt" }, fallback("new prompt"),
    );
    await commands.interruptTurn("thread-1", "turn-1");
    commands.reactToTurnLifecycle(interruptedThread());
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(2));

    olderStart.resolve(turnStart());
    await Promise.resolve();
    await Promise.resolve();
    newerStart.resolve(turnStart());
    await Promise.resolve();
    await Promise.resolve();
    await commands.interruptTurn("thread-1", "turn-1");
    commands.reactToTurnLifecycle(interruptedThread());
    await Promise.resolve();

    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  it("reports guidance discarded by invalidation so the customer can resend it", async () => {
    const store = createWorkbenchStore();
    const commands = new TurnCommands({
      client: {
        startTurn: vi.fn(async () => turnStart()),
        steerTurn: vi.fn(async () => undefined),
      } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });

    // Nothing unacknowledged: a routine hydration must not disturb the queue.
    commands.invalidate();
    expect(store.getState().discardedGuidanceRevision).toBe(0);

    await commands.steerTurn(
      "thread-1",
      "turn-1",
      { prompt: "补一段风险说明" },
      { prompt: "补一段风险说明", explicitSkills: [], externalCapabilities: [] },
    );
    commands.invalidate();
    expect(store.getState().discardedGuidanceRevision).toBe(1);

    // Already dropped, so a following resync reports nothing new.
    commands.invalidate();
    expect(store.getState().discardedGuidanceRevision).toBe(1);
  });

  it("hands unconfirmed guidance back to the customer to resend or discard", async () => {
    const startTurn = vi.fn(async () => turnStart());
    const store = createWorkbenchStore();
    const commands = new TurnCommands({
      client: { startTurn, steerTurn: vi.fn(async () => undefined) } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });
    const fallback = {
      prompt: "补一段风险说明", explicitSkills: [], externalCapabilities: [],
    };

    await commands.steerTurn("thread-1", "turn-1", { prompt: "补一段风险说明" }, fallback);
    commands.invalidate();

    const [entry] = store.getState().discardedGuidance;
    expect(entry).toMatchObject({ threadId: "thread-1", prompt: "补一段风险说明" });
    // The resend uses the request the steer would have fallen back to, not a reconstruction.
    await commands.resendDiscardedGuidance(entry!.id);
    expect(startTurn).toHaveBeenCalledWith("thread-1", fallback, "request-1");
    expect(store.getState().discardedGuidance).toEqual([]);
  });

  it("drops unconfirmed guidance the customer decided against", async () => {
    const store = createWorkbenchStore();
    const commands = new TurnCommands({
      client: { steerTurn: vi.fn(async () => undefined) } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });

    await commands.steerTurn(
      "thread-1", "turn-1", { prompt: "不要了" },
      { prompt: "不要了", explicitSkills: [], externalCapabilities: [] },
    );
    commands.invalidate();
    const [entry] = store.getState().discardedGuidance;
    commands.dismissDiscardedGuidance(entry!.id);

    expect(store.getState().discardedGuidance).toEqual([]);
  });

  it("does not report guidance the thread already committed", async () => {
    const store = createWorkbenchStore();
    const commands = new TurnCommands({
      client: {
        startTurn: vi.fn(async () => turnStart()),
        steerTurn: vi.fn(async () => undefined),
      } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, () => "request-1"),
      requestId: () => "request-1",
      store,
    }, { upsertThread: vi.fn() });

    await commands.steerTurn(
      "thread-1",
      "turn-1",
      { prompt: "已经送达的引导" },
      { prompt: "已经送达的引导", explicitSkills: [], externalCapabilities: [] },
    );
    commands.reactToTurnLifecycle({
      id: "thread-1",
      name: null,
      preview: "",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "",
      turns: [{
        id: "turn-1",
        state: "inProgress",
        items: [{
          id: "item-1",
          kind: "userMessage",
          state: "completed",
          text: "已经送达的引导",
          terminalInteractionCount: 0,
        }],
      }],
    });
    commands.invalidate();

    expect(store.getState().discardedGuidanceRevision).toBe(0);
  });

  it("does not upsert a terminal confirmation read after invalidation", async () => {
    vi.useFakeTimers();
    const older = deferred<ReturnType<typeof historyPage>>();
    const newer = deferred<ReturnType<typeof historyPage>>();
    const store = createWorkbenchStore();
    store.setState({ threads: { "thread-1": activeThread() } });
    const mutations = new MutationCoordinator(store, () => "request-1");
    const upsertThread = vi.fn();
    const readThreadHistory = vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const commands = new TurnCommands({
      client: { readThreadHistory } as unknown as LocalApiClient,
      mutations,
      requestId: () => "request-1",
      store,
    }, { upsertThread });

    commands.reactToTurnLifecycle(activeThread());
    await vi.advanceTimersByTimeAsync(100);
    commands.invalidate();
    mutations.invalidateAuthority();
    commands.reactToTurnLifecycle(activeThread());
    await vi.advanceTimersByTimeAsync(100);
    older.resolve(historyPage(activeThread()));
    await Promise.resolve();
    await Promise.resolve();

    expect(upsertThread).not.toHaveBeenCalled();
    commands.reactToTurnLifecycle(activeThread());
    await vi.advanceTimersByTimeAsync(100);
    expect(readThreadHistory).toHaveBeenCalledTimes(2);
    newer.resolve(historyPage(activeThread()));
    await Promise.resolve();
    await Promise.resolve();
    expect(upsertThread).toHaveBeenCalledOnce();
  });
});

function activeThread() {
  return {
    id: "thread-1", name: null, preview: "active", ephemeral: false,
    modelProvider: "catalyst", cwd: "", turns: [{
      id: "turn-1", state: "inProgress" as const, items: [{
        id: "agent-1", kind: "agentMessage" as const,
        state: "completed" as const, text: "done",
      }],
    }],
  };
}

function historyPage(thread: ThreadResource) {
  return {
    representation: "history.v1" as const,
    thread,
    nextCursor: null,
    activeTurnId: thread.turns.find((turn) => turn.state === "inProgress")?.id ?? null,
  };
}

function interruptedThread() {
  return {
    ...activeThread(),
    turns: [{ ...activeThread().turns[0], state: "interrupted" as const }],
  };
}

function completedThread() {
  return {
    ...activeThread(),
    turns: [{ ...activeThread().turns[0], state: "completed" as const }],
  };
}

function turnStart() {
  return {
    clientRequestId: "request-1",
    threadId: "thread-1",
    turnId: "turn-new",
    presentation: { visibleSkills: [], selectedSkills: [] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
