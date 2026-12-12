import { describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  EventEnvelope,
  ThreadResource,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { initialTransferStationState } from "../transfer-station/state";
import { initialBrokerReportsState } from "../research-repository/broker-reports/state";
import { EventSyncCoordinator } from "./EventSyncCoordinator";
import type { ThreadHydrationToken } from "./ThreadCommands";

const activeAccount: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
};

const thread: ThreadResource = {
  id: "thread-1",
  name: null,
  preview: "hello",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "",
  turns: [],
};

function event(sequence: number): EventEnvelope {
  return {
    serviceInstanceId: "service-1",
    sequence,
    revision: sequence,
    kind: "thread.updated",
    payload: thread,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function dependencies() {
  return {
    automation: {
      acceptAppliedEvents: vi.fn(),
      invalidate: vi.fn(),
    },
    integration: {
      acceptAppliedEvents: vi.fn(),
      invalidateEpoch: vi.fn(),
    },
    meeting: {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(),
    },
    mutations: {
      invalidateAuthority: vi.fn(),
      invalidatePublicationAuthority: vi.fn(),
    },
    researchRepository: {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(),
      invalidate: vi.fn(),
    },
    selectedChannel: {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(),
    },
    settings: {
      acceptAppliedEvents: vi.fn(),
      invalidate: vi.fn(),
    },
    threads: {
      beginHydration: vi.fn((_threadId: string): ThreadHydrationToken => ({ epoch: {} })),
      invalidateAllHydrations: vi.fn(),
      invalidateArchivedHydration: vi.fn(),
      invalidateHydration: vi.fn(),
      reactToTurnLifecycle: vi.fn(),
      refreshMissingTerminalTurn: vi.fn(),
      scheduleHydration: vi.fn(async (
        _threadId: string,
        _token: ThreadHydrationToken,
      ) => undefined),
    },
    workspace: {
      acceptAppliedEvents: vi.fn(),
      invalidateAuthority: vi.fn(),
    },
  };
}

function frameQueueFixture(maxBytes = 1_000_000) {
  interface TestSocket {
    onopen: (() => void) | null;
    onmessage: ((message: { data: string }) => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    close: ReturnType<typeof vi.fn>;
  }
  const sockets: TestSocket[] = [];
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const store = createWorkbenchStore();
  store.setState({
    account: activeAccount,
    rootState: "ready",
    serviceInstanceId: "service-1",
  });
  const runtime = {
    hydrate: vi.fn(async () => undefined),
    hydrateAuthoritativeThrough: vi.fn(async () => undefined),
    invalidateHydration: vi.fn(() => false),
  };
  const domains = dependencies();
  const coordinator = new EventSyncCoordinator({
    client: {
      createEventSocket: () => {
        const socket: TestSocket = {
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          close: vi.fn(() => socket.onclose?.()),
        };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    } as unknown as LocalApiClient,
    eventQueueBudget: { maxBytes, maxCount: 10 },
    runtime,
    store,
    ...domains,
  });
  const disconnect = coordinator.connectEvents();
  return { disconnect, domains, frames, runtime, sockets, store };
}

describe("EventSyncCoordinator", () => {
  it("delivers a frame batch once when animation and fallback callbacks compete", async () => {
    vi.useFakeTimers();
    const fixture = frameQueueFixture();
    try {
      fixture.sockets[0].onmessage?.({ data: JSON.stringify(event(1)) });
      fixture.frames[0](0);
      await vi.advanceTimersByTimeAsync(16);
      fixture.frames[0](16);

      expect(fixture.store.getState().lastSequence).toBe(1);
      expect(fixture.domains.workspace.acceptAppliedEvents).toHaveBeenCalledOnce();
      expect(fixture.runtime.hydrate).not.toHaveBeenCalled();
    } finally {
      fixture.disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("retires a queued frame when its connection stops", async () => {
    vi.useFakeTimers();
    const fixture = frameQueueFixture();
    try {
      fixture.sockets[0].onmessage?.({ data: JSON.stringify(event(1)) });
      fixture.disconnect();
      fixture.frames[0](0);
      await vi.advanceTimersByTimeAsync(500);

      expect(fixture.store.getState().lastSequence).toBe(0);
      expect(fixture.store.getState().connection).toBe("closed");
      expect(fixture.domains.workspace.acceptAppliedEvents).not.toHaveBeenCalled();
      expect(fixture.sockets).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fixture.disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("does not let a canceled socket frame flush its replacement socket's batch", async () => {
    vi.useFakeTimers();
    const fixture = frameQueueFixture();
    try {
      fixture.sockets[0].onmessage?.({ data: JSON.stringify(event(1)) });
      fixture.sockets[0].onclose?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(fixture.sockets).toHaveLength(2);

      fixture.sockets[1].onmessage?.({ data: JSON.stringify(event(1)) });
      fixture.frames[0](500);
      expect(fixture.store.getState().lastSequence).toBe(0);
      expect(fixture.domains.workspace.acceptAppliedEvents).not.toHaveBeenCalled();

      fixture.frames[1](501);
      expect(fixture.store.getState().lastSequence).toBe(1);
      expect(fixture.domains.workspace.acceptAppliedEvents).toHaveBeenCalledOnce();
    } finally {
      fixture.disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("recovers through the latest sequence when cumulative frame bytes exceed the budget", () => {
    vi.useFakeTimers();
    const first = JSON.stringify({ ...event(1), payload: { ...thread, name: "汉字" } });
    const second = JSON.stringify(event(2));
    const maxBytes = new TextEncoder().encode(first + second).length - 1;
    const fixture = frameQueueFixture(maxBytes);
    try {
      fixture.sockets[0].onmessage?.({ data: first });
      fixture.sockets[0].onmessage?.({ data: second });
      fixture.frames[0](0);

      expect(fixture.runtime.hydrateAuthoritativeThrough).toHaveBeenCalledOnce();
      expect(fixture.runtime.hydrateAuthoritativeThrough).toHaveBeenCalledWith(2);
      expect(fixture.sockets[0].close).toHaveBeenCalledOnce();
      expect(fixture.store.getState().lastSequence).toBe(0);
      expect(fixture.domains.workspace.acceptAppliedEvents).not.toHaveBeenCalled();
    } finally {
      fixture.disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("requests bounded recovery for a terminal identity missing its turn", () => {
    const store = createWorkbenchStore();
    store.setState({
      serviceInstanceId: "service-1",
      threads: { [thread.id]: thread },
      threadOrder: [thread.id],
    });
    const deps = dependencies();
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...deps,
    });

    expect(coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 7,
      kind: "thread.updated",
      payload: { threadId: thread.id, turnId: "turn-1" },
    })).toBe("applied");

    expect(deps.threads.reactToTurnLifecycle).not.toHaveBeenCalled();
    expect(deps.threads.refreshMissingTerminalTurn).toHaveBeenCalledWith(
      thread.id,
      "turn-1",
      thread,
    );
  });

  it("does not refresh a terminal checkpoint already completed by the raw fold", () => {
    const running = {
      ...thread,
      turns: [{ id: "turn-1", state: "inProgress" as const, items: [] }],
    };
    const store = createWorkbenchStore();
    store.setState({
      serviceInstanceId: "service-1",
      threads: { [thread.id]: running },
      threadOrder: [thread.id],
    });
    const deps = dependencies();
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...deps,
    });

    expect(coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "turn/completed",
      payload: {
        threadId: thread.id,
        turn: { id: "turn-1", status: "completed", items: [] },
      },
    })).toBe("applied");
    expect(coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 2,
      kind: "thread.updated",
      payload: { threadId: thread.id, turnId: "turn-1" },
    })).toBe("applied");

    expect(deps.threads.refreshMissingTerminalTurn).not.toHaveBeenCalled();
  });

  it("hydrates a legacy claim once and exposes notice only after success", async () => {
    let finishHydration!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydration = resolve;
    });
    const runtime = {
      hydrate: vi.fn(() => hydration),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        accountId: "account-a",
        accountEpoch: 2,
        authoritySource: "live",
        capabilities: [],
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });
    const claim: EventEnvelope = {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 3 },
    };

    expect(coordinator.acceptEvent(claim)).toBe("applied");
    expect(runtime.hydrate).toHaveBeenCalledOnce();
    expect(runtime.hydrate).toHaveBeenCalledWith(1);
    expect(store.getState().legacyHistoryNotice).toBe(false);
    finishHydration();
    await vi.waitFor(() => {
      expect(store.getState().legacyHistoryNotice).toBe(true);
    });
  });

  it("reuses an account-transition hydration for a subsequently buffered claim", async () => {
    let finishHydration!: () => void;
    const runtime = {
      hydrate: vi.fn(() => new Promise<void>((resolve) => {
        finishHydration = resolve;
      })),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1" });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountId: "account-a",
        accountEpoch: 2,
        authoritySource: "live",
        capabilities: [],
      },
    });
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 2,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 3 },
    });

    expect(runtime.hydrate).toHaveBeenCalledOnce();
    finishHydration();
    await vi.waitFor(() => {
      expect(store.getState().legacyHistoryNotice).toBe(true);
    });
    expect(runtime.hydrate).toHaveBeenCalledOnce();
  });

  it("does not publish a legacy notice when a later queued hydration fails", async () => {
    let finishFirstHydration!: () => void;
    const firstHydration = new Promise<void>((resolve) => {
      finishFirstHydration = resolve;
    });
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(firstHydration)
        .mockRejectedValueOnce(new Error("later hydration failed")),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    const resync = coordinator.resync(0);
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 3 },
    });
    expect(coordinator.resync(1)).toBe(resync);

    finishFirstHydration();
    await expect(resync).rejects.toThrow("later hydration failed");

    expect(runtime.hydrate).toHaveBeenCalledTimes(2);
    expect(store.getState().legacyHistoryNotice).toBe(false);
  });

  it("keeps the current catalog visible while a resync is pending", () => {
    const runtime = {
      hydrate: vi.fn(() => new Promise<void>(() => undefined)),
      invalidateHydration: vi.fn(() => false),
    };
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
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    void coordinator.resync(0);

    expect(store.getState().catalogStatus).toBe("ready");
    expect(store.getState().providerCatalog).not.toBeNull();
  });

  it("lets only the newer resync publish a claim buffered behind account.updated", async () => {
    const firstHydration = deferred<void>();
    const secondHydration = deferred<void>();
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(firstHydration.promise)
        .mockReturnValueOnce(secondHydration.promise),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: {
        ...activeAccount,
        accountId: "account-a",
        accountEpoch: 1,
        authoritySource: "live",
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });
    const firstResync = coordinator.resync(0);
    coordinator.acceptEvents([
      {
        serviceInstanceId: "service-1",
        sequence: 1,
        revision: 1,
        kind: "account.updated",
        payload: {
          ...activeAccount,
          accountId: "account-a",
          accountEpoch: 2,
          authoritySource: "live",
        },
      },
      {
        serviceInstanceId: "service-1",
        sequence: 2,
        revision: 2,
        kind: "legacyHistory.claimed",
        payload: { schemaVersion: 1, resourceCount: 1 },
      },
    ]);

    firstHydration.resolve();
    await firstResync;
    expect(runtime.hydrate).toHaveBeenCalledTimes(2);
    expect(store.getState().legacyHistoryNotice).toBe(false);

    secondHydration.resolve();
    await vi.waitFor(() => {
      expect(store.getState().legacyHistoryNotice).toBe(true);
    });
  });

  it("keeps a pending claim after transient hydration failure for a later resync", async () => {
    const failedHydration = deferred<void>();
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(failedHydration.promise)
        .mockResolvedValueOnce(undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: {
        ...activeAccount,
        accountId: "account-a",
        accountEpoch: 2,
        authoritySource: "live",
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 1 },
    });
    const firstResync = coordinator.resync(1);
    failedHydration.reject(new Error("transient hydrate failure"));
    await expect(firstResync).rejects.toThrow("transient hydrate failure");
    expect(store.getState().legacyHistoryNotice).toBe(false);

    await coordinator.resync(1);

    expect(runtime.hydrate).toHaveBeenCalledTimes(2);
    expect(store.getState().legacyHistoryNotice).toBe(true);
  });

  it("keeps a pending legacy claim when the event socket disconnects during hydration", async () => {
    interface TestSocket {
      onclose: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const socket: TestSocket = { onclose: null, close: vi.fn() };
    const hydration = deferred<void>();
    const store = createWorkbenchStore();
    store.setState({
      account: {
        ...activeAccount,
        accountId: "account-a",
        accountEpoch: 2,
        authoritySource: "live",
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {
        createEventSocket: vi.fn(() => socket as unknown as WebSocket),
      } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(() => hydration.promise),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents();

    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 1 },
    });
    socket.onclose?.();
    hydration.resolve();
    await vi.waitFor(() => {
      expect(store.getState().legacyHistoryNotice).toBe(true);
    });

    disconnect();
  });

  it("does not publish a pending legacy notice after account authority replacement", async () => {
    let finishHydration!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydration = resolve;
    });
    const previous = {
      ...activeAccount,
      accountEpoch: 1,
      authoritySource: "live" as const,
      accountId: "account-a",
    };
    const replacement = {
      ...activeAccount,
      accountEpoch: 2,
      authoritySource: "live" as const,
      accountId: "account-b",
    };
    const store = createWorkbenchStore();
    store.setState({
      account: previous,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(() => hydration),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 1 },
    });

    store.setState({ account: replacement });
    coordinator.acceptAccountMutation(previous, replacement);
    finishHydration();
    await hydration;
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().legacyHistoryNotice).toBe(false);
  });

  it.each([
    ["malformed JSON", "{"],
    ["malformed envelope", JSON.stringify({ kind: "thread.updated", payload: {} })],
  ])("resyncs and reconnects after malformed event input: %s", async (_label, data) => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    let finishHydrate!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydrate = resolve;
    });
    const runtime = {
      hydrate: vi.fn(() => hydration),
      invalidateHydration: vi.fn(() => false),
    };
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents();
    sockets[0].onmessage?.({ data });

    expect(runtime.hydrate).toHaveBeenCalledWith(undefined);
    expect(sockets[0].close).toHaveBeenCalledOnce();
    finishHydrate();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));

    disconnect();
  });

  it("applies queued events on a timer when the window stops painting frames", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    vi.useFakeTimers();
    // An occluded or minimised window keeps receiving messages but never runs an animation frame
    // callback. A rAF-only flush parks the queue there until it overflows its budget, and every
    // overflow costs a full authoritative resync.
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    let socket!: TestSocket;
    const createEventSocket = vi.fn(() => {
      socket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents();

    try {
      socket.onmessage?.({ data: JSON.stringify(event(1)) });
      expect(store.getState().lastSequence).toBe(0);
      await vi.advanceTimersByTimeAsync(16);
      expect(store.getState().lastSequence).toBe(1);
    } finally {
      disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("owns malformed-event resync rejection before scheduling reconnect", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    vi.useFakeTimers();
    const record = vi.fn(async () => undefined);
    vi.stubGlobal("window", {
      catalystDesktop: {
        diagnostics: {
          event: vi.fn(async () => undefined),
          record,
        },
      },
    });
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => {
          throw new Error("hydrate unavailable");
        }),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents();

    try {
      sockets[0].onmessage?.({ data: "{" });
      expect(sockets[0].close).toHaveBeenCalledOnce();
      expect(store.getState().connection).toBe("reconnecting");

      await vi.advanceTimersByTimeAsync(499);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        operation: "events.sync.cleanup",
      }));
      expect(record).toHaveBeenCalledOnce();
    } finally {
      disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("bounds the frame event queue by count and resyncs through the latest sequence", () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    let socket!: TestSocket;
    const createEventSocket = vi.fn(() => {
      socket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(),
      };
      return socket as unknown as WebSocket;
    });
    const hydrateAuthoritativeThrough = vi.fn(async () => undefined);
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      eventQueueBudget: { maxBytes: 1_000_000, maxCount: 1 },
      runtime: {
        hydrate: vi.fn(async () => undefined),
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => false),
      },
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents();
    socket.onmessage?.({ data: JSON.stringify(event(1)) });
    socket.onmessage?.({ data: JSON.stringify(event(2)) });

    expect(hydrateAuthoritativeThrough).toHaveBeenCalledOnce();
    expect(hydrateAuthoritativeThrough).toHaveBeenCalledWith(2);
    expect(socket.close).toHaveBeenCalledOnce();
    disconnect();
  });

  it("terminates on an oversized frame whose sequence cannot be parsed", () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    let socket!: TestSocket;
    const createEventSocket = vi.fn(() => {
      socket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      return socket as unknown as WebSocket;
    });
    const data = JSON.stringify({
      ...event(1),
      kind: "future.event",
      payload: { value: "汉" },
    });
    const hydrate = vi.fn(async () => undefined);
    const hydrateAuthoritativeThrough = vi.fn(async () => undefined);
    const onTerminalFailure = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      eventQueueBudget: { maxBytes: data.length, maxCount: 10 },
      runtime: {
        hydrate,
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => false),
      },
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents(undefined, onTerminalFailure);
    socket.onmessage?.({ data });

    expect(hydrateAuthoritativeThrough).not.toHaveBeenCalled();
    expect(hydrate).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(onTerminalFailure).toHaveBeenCalledWith(expect.objectContaining({
      code: "event_schema_incompatible",
      retryable: false,
    }));
    expect(createEventSocket).toHaveBeenCalledOnce();
    disconnect();
  });

  it("closes before authoritative hydration, reconnects after it, and leaves concurrent events for journal replay", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const hydration = deferred<void>();
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1", rootState: "ready" });
    const hydrateAuthoritativeThrough = vi.fn(async () => {
      await hydration.promise;
      store.setState({ lastSequence: 5, rootState: "ready" });
    });
    const deps = dependencies();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...deps,
    });
    const disconnect = coordinator.connectEvents();

    sockets[0].onmessage?.({
      data: JSON.stringify({ kind: "resyncRequired", latest: 5 }),
    });
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(hydrateAuthoritativeThrough).toHaveBeenCalledWith(5);
    expect(store.getState().connection).toBe("reconnecting");
    expect(store.getState().rootState).toBe("ready");
    expect(sockets[0].close.mock.invocationCallOrder[0]).toBeLessThan(
      hydrateAuthoritativeThrough.mock.invocationCallOrder[0],
    );
    expect(sockets).toHaveLength(1);

    coordinator.acceptEvent(event(6));
    expect(store.getState().lastSequence).toBe(0);
    hydration.resolve();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));

    expect(createEventSocket).toHaveBeenNthCalledWith(2, 5);
    expect(store.getState().lastSequence).toBe(5);
    expect(store.getState().threadOrder).toEqual([]);

    sockets[1].onmessage?.({ data: JSON.stringify(event(6)) });
    sockets[1].onopen?.();
    expect(store.getState().lastSequence).toBe(6);
    expect(deps.workspace.acceptAppliedEvents).toHaveBeenCalledOnce();
    expect(deps.workspace.acceptAppliedEvents).toHaveBeenCalledWith([event(6)]);
    disconnect();
  });

  it("diagnoses authoritative recovery failure once before delayed reconnect", async () => {
    interface TestSocket {
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    vi.useFakeTimers();
    const record = vi.fn(async () => undefined);
    vi.stubGlobal("window", {
      catalystDesktop: {
        diagnostics: {
          event: vi.fn(async () => undefined),
          record,
        },
      },
    });
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onmessage: null,
        onclose: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        hydrateAuthoritativeThrough: vi.fn(async () => {
          throw new Error("authoritative hydration unavailable");
        }),
        invalidateHydration: vi.fn(() => false),
      },
      store: createWorkbenchStore(),
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents();

    try {
      sockets[0].onmessage?.({
        data: JSON.stringify({ kind: "resyncRequired", latest: 5 }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(record).toHaveBeenCalledOnce();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        operation: "events.authoritative-resync.recovery",
      }));

      await vi.advanceTimersByTimeAsync(499);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
    } finally {
      disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("bounds buffered resync events and replaces skipped incremental state", async () => {
    const firstHydration = deferred<void>();
    const hydrateAuthoritativeThrough = vi.fn(async () => undefined);
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1" });
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      resyncBufferBudget: { maxBytes: 1_000_000, maxCount: 1 },
      runtime: {
        hydrate: vi.fn(() => firstHydration.promise),
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => true),
      },
      store,
      ...dependencies(),
    });

    const resync = coordinator.resync(0);
    coordinator.acceptEvent(event(1));
    expect(coordinator.acceptEvent(event(2))).toBe("resyncRequired");
    firstHydration.resolve();
    await resync;

    expect(hydrateAuthoritativeThrough).toHaveBeenCalledOnce();
    expect(hydrateAuthoritativeThrough).toHaveBeenCalledWith(2);
    expect(store.getState().lastSequence).toBe(0);
  });

  it("measures buffered resync events in UTF-8 bytes", async () => {
    const firstHydration = deferred<void>();
    const buffered = {
      ...event(1),
      kind: "future.event",
      payload: { value: "汉" },
    };
    const encoded = JSON.stringify(buffered);
    const hydrateAuthoritativeThrough = vi.fn(async () => undefined);
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      resyncBufferBudget: { maxBytes: encoded.length, maxCount: 10 },
      runtime: {
        hydrate: vi.fn(() => firstHydration.promise),
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => true),
      },
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const resync = coordinator.resync(0);
    expect(coordinator.acceptEvent(buffered)).toBe("resyncRequired");
    firstHydration.resolve();
    await resync;

    expect(hydrateAuthoritativeThrough).toHaveBeenCalledWith(1);
  });

  it("coalesces pending resync requests to one latest watermark", async () => {
    const firstHydration = deferred<void>();
    const secondHydration = deferred<void>();
    const hydrate = vi.fn()
      .mockReturnValueOnce(firstHydration.promise)
      .mockReturnValueOnce(secondHydration.promise);
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate,
        invalidateHydration: vi.fn(() => true),
      },
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const resync = coordinator.resync(1);
    expect(coordinator.resync(5)).toBe(resync);
    expect(coordinator.resync(3)).toBe(resync);
    firstHydration.resolve();
    await vi.waitFor(() => expect(hydrate).toHaveBeenNthCalledWith(2, 5));
    secondHydration.resolve();
    await resync;

    expect(hydrate).toHaveBeenCalledTimes(2);
  });

  it("advances unknown event kinds without resyncing", () => {
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1" });
    const runtime = {
      hydrate: vi.fn(async () => undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    expect(coordinator.acceptEvent({
      ...event(1),
      kind: "future.event",
      payload: { additive: true },
    })).toBe("applied");
    expect(store.getState().lastSequence).toBe(1);
    expect(runtime.hydrate).not.toHaveBeenCalled();
  });

  it("turns runtime resync markers into authoritative recovery", () => {
    const store = createWorkbenchStore();
    store.setState({ serviceInstanceId: "service-1" });
    const hydrateAuthoritativeThrough = vi.fn(async () => undefined);
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        hydrateAuthoritativeThrough,
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });

    expect(coordinator.acceptEvent({
      ...event(1),
      kind: "runtime.resyncRequired",
      payload: {},
    })).toBe("applied");
    expect(hydrateAuthoritativeThrough).toHaveBeenCalledWith(1);
  });

  it("terminates without resync or reconnect for an invalid known event payload", () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      lastSequence: 12,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const runtime = {
      hydrate: vi.fn(async () => undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    const onTerminalFailure = vi.fn();
    const disconnect = coordinator.connectEvents(undefined, onTerminalFailure);
    expect(createEventSocket).toHaveBeenNthCalledWith(1, 12);

    sockets[0].onmessage?.({
      data: JSON.stringify({
        serviceInstanceId: "service-1",
        sequence: 13,
        revision: 13,
        kind: "thread.updated",
        payload: {},
      }),
    });

    expect(runtime.hydrate).not.toHaveBeenCalled();
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(createEventSocket).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({
      connection: "closed",
      failure: {
        code: "event_schema_incompatible",
        retryable: false,
      },
      lastSequence: 12,
      resyncRequired: true,
    });
    expect(onTerminalFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "event_schema_incompatible",
        retryable: false,
      }),
    );

    disconnect();
  });

  it("discards socket callbacks that arrive after the connection is stopped", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const runtime = {
      hydrate: vi.fn(async () => undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const onLive = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });
    const schedule = vi.spyOn(globalThis, "setTimeout");

    const disconnect = coordinator.connectEvents(onLive);
    const lateOpen = sockets[0].onopen;
    const lateMessage = sockets[0].onmessage;
    const lateClose = sockets[0].onclose;
    disconnect();
    lateOpen?.();
    lateMessage?.({ data: JSON.stringify(event(1)) });
    lateClose?.();

    expect(store.getState().connection).toBe("closed");
    expect(store.getState().lastSequence).toBe(0);
    expect(store.getState().threadOrder).toEqual([]);
    expect(runtime.hydrate).not.toHaveBeenCalled();
    expect(onLive).not.toHaveBeenCalled();
    expect(createEventSocket).toHaveBeenCalledOnce();
    expect(schedule).not.toHaveBeenCalled();
    schedule.mockRestore();
  });

  it("discards callbacks from a socket replaced within the current connection", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    vi.useFakeTimers();
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const onLive = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents(onLive);

    try {
      const staleOpen = sockets[0].onopen;
      const staleMessage = sockets[0].onmessage;
      const staleClose = sockets[0].onclose;
      const staleError = sockets[0].onerror;
      staleMessage?.({ data: JSON.stringify(event(1)) });
      staleClose?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(2);

      staleOpen?.();
      expect(store.getState().connection).toBe("reconnecting");
      expect(onLive).not.toHaveBeenCalled();

      sockets[1].onopen?.();
      staleMessage?.({ data: JSON.stringify(event(1)) });
      staleError?.();
      staleClose?.();
      await vi.advanceTimersByTimeAsync(500);

      expect(store.getState().connection).toBe("live");
      expect(store.getState().lastSequence).toBe(0);
      expect(onLive).toHaveBeenCalledOnce();
      expect(sockets[1].close).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(2);
    } finally {
      disconnect();
      vi.useRealTimers();
    }
  });

  it("active socket error closes once and reconnects only from onclose", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    vi.useFakeTimers();
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const store = createWorkbenchStore();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      ...dependencies(),
    });
    const disconnect = coordinator.connectEvents();

    try {
      sockets[0].onerror?.();
      sockets[0].onerror?.();

      expect(sockets[0].close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(sockets).toHaveLength(1);

      sockets[0].onclose?.();
      expect(store.getState().connection).toBe("reconnecting");
      expect(store.getState().rootState).toBe("degraded");
      expect(vi.getTimerCount()).toBe(1);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(499);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
    } finally {
      disconnect();
      vi.useRealTimers();
    }
  });

  it("does not consume a stopped connection's claim after reconnect hydration", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    let finishHydrate!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydrate = resolve;
    });
    const runtime = {
      hydrate: vi.fn(() => hydration),
      invalidateHydration: vi.fn(() => true),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "degraded",
      serviceInstanceId: "service-1",
    });
    const onLive = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents(onLive);
    sockets[0].onopen?.();
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload: { schemaVersion: 1, resourceCount: 1 },
    });
    expect(runtime.hydrate).toHaveBeenCalledWith(undefined);

    disconnect();
    finishHydrate();
    await hydration;
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.invalidateHydration).toHaveBeenCalledOnce();
    expect(store.getState().connection).toBe("closed");
    expect(store.getState().lastSequence).toBe(0);
    expect(store.getState().threadOrder).toEqual([]);
    expect(store.getState().legacyHistoryNotice).toBe(false);
    expect(onLive).not.toHaveBeenCalled();

    const reconnect = coordinator.connectEvents(onLive);
    sockets[1].onopen?.();
    await vi.waitFor(() => expect(onLive).toHaveBeenCalledOnce());
    expect(runtime.hydrate).toHaveBeenCalledTimes(2);
    expect(store.getState().legacyHistoryNotice).toBe(false);
    expect(createEventSocket).toHaveBeenCalledTimes(2);
    reconnect();
  });

  it("keeps a retired resync loop out of the next connection's queue", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    const sockets: TestSocket[] = [];
    const createEventSocket = vi.fn(() => {
      const socket: TestSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    let finishA!: () => void;
    let finishB!: () => void;
    let finishC!: () => void;
    const hydrateA = new Promise<void>((resolve) => { finishA = resolve; });
    const hydrateB = new Promise<void>((resolve) => { finishB = resolve; });
    const hydrateC = new Promise<void>((resolve) => { finishC = resolve; });
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(hydrateA)
        .mockReturnValueOnce(hydrateB)
        .mockReturnValueOnce(hydrateC),
      invalidateHydration: vi.fn(() => true),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "degraded",
      serviceInstanceId: "service-1",
    });
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });
    const onLiveA = vi.fn();
    const onLiveB = vi.fn();

    const disconnectA = coordinator.connectEvents(onLiveA);
    sockets[0].onopen?.();
    expect(runtime.hydrate).toHaveBeenNthCalledWith(1, undefined);

    store.setState({ legacyHistoryNotice: true });
    const disconnectB = coordinator.connectEvents(onLiveB);
    expect(store.getState().legacyHistoryNotice).toBe(true);
    sockets[1].onopen?.();
    sockets[1].onmessage?.({
      data: JSON.stringify({ kind: "resyncRequired", latest: 42 }),
    });
    expect(runtime.hydrate).toHaveBeenNthCalledWith(2, undefined);

    finishA();
    await hydrateA;
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.hydrate).toHaveBeenCalledTimes(2);
    expect(onLiveA).not.toHaveBeenCalled();
    expect(onLiveB).not.toHaveBeenCalled();

    finishB();
    await hydrateB;
    await vi.waitFor(() => {
      expect(runtime.hydrate).toHaveBeenNthCalledWith(3, 42);
    });
    expect(onLiveB).not.toHaveBeenCalled();

    finishC();
    await hydrateC;
    await vi.waitFor(() => expect(sockets).toHaveLength(3));
    sockets[2].onopen?.();
    await vi.waitFor(() => expect(onLiveB).toHaveBeenCalledOnce());

    disconnectA();
    disconnectB();
  });

  it("starts a new owner when resync arrives after the prior loop drains", async () => {
    let finishA!: () => void;
    let finishB!: () => void;
    const hydrateA = new Promise<void>((resolve) => { finishA = resolve; });
    const hydrateB = new Promise<void>((resolve) => { finishB = resolve; });
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(hydrateA)
        .mockReturnValueOnce(hydrateB),
      invalidateHydration: vi.fn(() => true),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store: createWorkbenchStore(),
      ...dependencies(),
    });

    const first = coordinator.resync();
    let second: Promise<void> | undefined;
    finishA();
    queueMicrotask(() => {
      second = coordinator.resync(42);
    });
    await hydrateA;
    await vi.waitFor(() => {
      expect(runtime.hydrate).toHaveBeenNthCalledWith(2, 42);
    });

    finishB();
    await first;
    await second;
  });

  it("reports business-ready only after a resync queued at the prior completion boundary is idle", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    let socket!: TestSocket;
    const createEventSocket = vi.fn(() => {
      socket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      return socket as unknown as WebSocket;
    });
    let finishA!: () => void;
    let finishB!: () => void;
    const hydrateA = new Promise<void>((resolve) => { finishA = resolve; });
    const hydrateB = new Promise<void>((resolve) => { finishB = resolve; });
    const runtime = {
      hydrate: vi.fn()
        .mockReturnValueOnce(hydrateA)
        .mockReturnValueOnce(hydrateB),
      invalidateHydration: vi.fn(() => true),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "degraded",
      serviceInstanceId: "service-1",
    });
    const onLive = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents(onLive);
    socket.onopen?.();
    expect(runtime.hydrate).toHaveBeenNthCalledWith(1, undefined);

    finishA();
    queueMicrotask(() => {
      void coordinator.resync(42);
    });
    await hydrateA;
    await vi.waitFor(() => {
      expect(runtime.hydrate).toHaveBeenNthCalledWith(2, 42);
    });
    expect(onLive).not.toHaveBeenCalled();

    finishB();
    await hydrateB;
    await vi.waitFor(() => expect(onLive).toHaveBeenCalledOnce());
    disconnect();
  });

  it("waits for a resync triggered by buffered pre-open events before reporting business-ready", async () => {
    interface TestSocket {
      onopen: (() => void) | null;
      onmessage: ((message: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }
    let socket!: TestSocket;
    const createEventSocket = vi.fn(() => {
      socket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: vi.fn(() => socket.onclose?.()),
      };
      return socket as unknown as WebSocket;
    });
    let finishHydrate!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydrate = resolve;
    });
    const runtime = {
      hydrate: vi.fn(() => hydration),
      invalidateHydration: vi.fn(() => false),
    };
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "booting",
      serviceInstanceId: "service-1",
    });
    const onLive = vi.fn();
    const coordinator = new EventSyncCoordinator({
      client: { createEventSocket } as unknown as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    const disconnect = coordinator.connectEvents(onLive);
    socket.onmessage?.({
      data: JSON.stringify({ ...event(1), serviceInstanceId: "service-2" }),
    });
    socket.onopen?.();

    expect(runtime.hydrate).toHaveBeenCalledWith(undefined);
    expect(onLive).not.toHaveBeenCalled();

    finishHydrate();
    await hydration;
    await vi.waitFor(() => expect(onLive).toHaveBeenCalledOnce());

    socket.onopen?.();
    expect(onLive).toHaveBeenCalledOnce();
    disconnect();
  });

  it("owns fire-and-forget resync rejection diagnostics", async () => {
    const record = vi.fn(async () => undefined);
    vi.stubGlobal("window", {
      catalystDesktop: {
        diagnostics: {
          event: vi.fn(async () => undefined),
          record,
        },
      },
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
      legacyHistoryNotice: true,
    });
    const runtime = {
      hydrate: vi.fn(async () => { throw new Error("hydrate unavailable"); }),
      invalidateHydration: vi.fn(() => false),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...dependencies(),
    });

    expect(coordinator.acceptEvent({ ...event(999), serviceInstanceId: "service-2" }))
      .toBe("resyncRequired");
    expect(store.getState().resyncRequired).toBe(true);
    expect(store.getState().legacyHistoryNotice).toBe(false);
    expect(runtime.hydrate).toHaveBeenCalledWith(undefined);
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({
      operation: "events.resync.foreign-service",
    })));
    vi.unstubAllGlobals();
  });

  it("buffers events during resync and replays them in sequence order", async () => {
    let finishHydrate!: () => void;
    const hydration = new Promise<void>((resolve) => {
      finishHydrate = resolve;
    });
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const runtime = {
      hydrate: vi.fn(() => hydration),
      invalidateHydration: vi.fn(() => false),
    };
    const deps = dependencies();
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...deps,
    });

    const resync = coordinator.resync(0);
    expect(deps.mutations.invalidatePublicationAuthority).not.toHaveBeenCalled();
    expect(deps.mutations.invalidateAuthority).not.toHaveBeenCalled();
    coordinator.acceptEvents([event(2), event(1)]);
    expect(store.getState().lastSequence).toBe(0);

    finishHydrate();
    await resync;

    expect(store.getState().lastSequence).toBe(2);
    expect(store.getState().threadOrder).toEqual(["thread-1"]);
  });

  it("invalidates mutation authority when account authority changes", () => {
    const store = createWorkbenchStore();
    store.setState({ legacyHistoryNotice: true });
    const deps = dependencies();
    const transferStation = {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(),
      invalidate: vi.fn(),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      transferStation,
      ...deps,
    });

    coordinator.acceptAccountMutation({
      ...activeAccount,
      accountEpoch: 1,
      authoritySource: "live",
      accountId: "account-a",
    }, {
      ...activeAccount,
      accountEpoch: 2,
      authoritySource: "live",
      accountId: "account-a",
      capabilities: [],
    });

    expect(deps.mutations.invalidateAuthority).toHaveBeenCalledOnce();
    expect(store.getState().legacyHistoryNotice).toBe(false);
    expect(deps.researchRepository.hardReset).toHaveBeenCalledOnce();
    expect(transferStation.hardReset).toHaveBeenCalledOnce();
    expect(deps.threads.invalidateAllHydrations).toHaveBeenCalledOnce();
  });

  it("invalidates old thread hydrations and resyncs an active account switch", async () => {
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
      threads: { "thread-1": thread },
      threadOrder: ["thread-1"],
      archivedThreads: { "thread-2": { ...thread, id: "thread-2" } },
      archivedThreadOrder: ["thread-2"],
      legacyHistoryNotice: true,
    });
    const runtime = {
      hydrate: vi.fn(async () => undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const deps = dependencies();
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...deps,
    });

    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "account-b",
        capabilities: [],
      },
    });

    expect(deps.threads.invalidateAllHydrations).toHaveBeenCalledOnce();
    expect(store.getState().legacyHistoryNotice).toBe(false);
    expect(store.getState().threads).toEqual({});
    await vi.waitFor(() => expect(runtime.hydrate).toHaveBeenCalledWith(1));
  });

  it("retires a pending unarchive hydration whose thread id is absent from the projection", async () => {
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
    });
    let finishPending!: () => void;
    const pending = new Promise<void>((resolve) => { finishPending = resolve; });
    let hydrationEpoch = {};
    const pendingThread = { ...thread, id: "pending-thread" };
    const deps = dependencies();
    deps.threads.beginHydration.mockImplementation(() => ({ epoch: hydrationEpoch }));
    deps.threads.invalidateAllHydrations.mockImplementation(() => { hydrationEpoch = {}; });
    deps.threads.scheduleHydration.mockImplementation(async (_threadId, token) => {
      await pending;
      if (token.epoch === hydrationEpoch) {
        store.setState({
          threads: { [pendingThread.id]: pendingThread },
          threadOrder: [pendingThread.id],
        });
      }
    });
    const runtime = {
      hydrate: vi.fn(async () => undefined),
      invalidateHydration: vi.fn(() => false),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime,
      store,
      ...deps,
    });

    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.unarchived",
      payload: { threadId: pendingThread.id },
    });
    expect(store.getState().threads[pendingThread.id]).toBeUndefined();
    coordinator.acceptEvent({
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "account-b",
        capabilities: [],
      },
    });
    finishPending();
    await pending;
    await Promise.resolve();

    expect(deps.threads.invalidateAllHydrations).toHaveBeenCalledOnce();
    expect(store.getState().threads[pendingThread.id]).toBeUndefined();
    await vi.waitFor(() => expect(runtime.hydrate).toHaveBeenCalledWith(2));
  });

  it("retires Transfer Station HTTP snapshots after an applied event", () => {
    const store = createWorkbenchStore();
    store.setState({
      account: activeAccount,
      rootState: "ready",
      serviceInstanceId: "service-1",
    });
    const deps = dependencies();
    const transferStation = {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(),
      invalidate: vi.fn(),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      transferStation,
      ...deps,
    });
    const transferEvent = {
      ...event(1),
      kind: "transferStation.updated",
      payload: { items: [] },
    } as EventEnvelope;

    coordinator.acceptEvent(transferEvent);

    expect(transferStation.acceptAppliedEvents).toHaveBeenCalledWith([transferEvent]);
  });

  it("does not restore account A product caches after an account event hard reset", () => {
    const store = createWorkbenchStore();
    store.setState((state) => ({
      account: {
        ...activeAccount,
        user: { id: "user-a", email: "a@example.com", name: "A", role: "user" },
      },
      rootState: "ready",
      serviceInstanceId: "service-1",
      transferStation: {
        ...state.transferStation,
        items: [{
          id: "private-transfer",
          sourceKind: "file",
          title: "private.pdf",
          status: "ready",
          error: null,
          createdAt: 1,
          updatedAt: 1,
        }],
      },
      researchRepository: {
        brokerReports: {
          ...state.researchRepository.brokerReports,
          history: [{ id: "private-report" } as never],
        },
      },
    }));
    const deps = dependencies();
    deps.researchRepository.hardReset.mockImplementation(() => {
      store.setState({ researchRepository: { brokerReports: initialBrokerReportsState() } });
    });
    const transferStation = {
      acceptAppliedEvents: vi.fn(),
      hardReset: vi.fn(() => {
        store.setState({ transferStation: initialTransferStationState() });
      }),
      invalidate: vi.fn(),
    };
    const coordinator = new EventSyncCoordinator({
      client: {} as LocalApiClient,
      runtime: {
        hydrate: vi.fn(async () => undefined),
        invalidateHydration: vi.fn(() => false),
      },
      store,
      transferStation,
      ...deps,
    });

    coordinator.acceptEvent({
      kind: "account.updated",
      payload: {
        ...activeAccount,
        accountEpoch: 1,
        authoritySource: "live",
        accountId: "user-b",
        user: { id: "user-b", email: "b@example.com", name: "B", role: "user" },
      },
      revision: 1,
      sequence: 1,
      serviceInstanceId: "service-1",
    });

    expect(store.getState().transferStation.items).toEqual([]);
    expect(store.getState().researchRepository.brokerReports.history).toEqual([]);
  });
});
