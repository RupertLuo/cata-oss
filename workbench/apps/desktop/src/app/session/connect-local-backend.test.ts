import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopLocalBackendBootstrap } from "../../local-backend/contracts";
import { createWorkbenchStore } from "../../state/workbench-store";
import {
  connectLocalBackend,
  createSessionLocalBackendBridge,
  type LocalBackendConnectorDependencies,
} from "./connect-local-backend";

const oldBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-old",
  transport: "stdio",
};

describe("connectLocalBackend", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects delayed results and new requests from a retired session bridge", async () => {
    let live = true;
    let resolve!: (value: unknown) => void;
    const request = vi.fn(() => new Promise((done) => { resolve = done; }));
    const subscribe = vi.fn();
    const bridge = createSessionLocalBackendBridge({ request, subscribe } as never, () => live);
    const pending = bridge.request({ method: "GET", path: "/v1/snapshot" } as never);
    const rejected = expect(pending).rejects.toThrow("retired");
    live = false;
    resolve({ status: 200 });
    await rejected;
    await expect(bridge.request({ method: "POST", path: "/v1/turns" } as never)).rejects.toThrow("retired");
    expect(() => bridge.subscribe(0)).toThrow("retired");
    expect(request).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("leaves active selection to hydrate, then connects events", async () => {
    const callOrder: string[] = [];
    const store = createWorkbenchStore();
    store.setState({ activeThreadId: "thread-1" });
    const commands = {
      hydrate: vi.fn(async () => {
        callOrder.push("hydrate");
      }),
      readThread: vi.fn(async (threadId: string) => {
        callOrder.push(`readThread:${threadId}`);
      }),
      connectEvents: vi.fn((onLive?: () => void) => {
        callOrder.push("connectEvents");
        onLive?.();
        return vi.fn();
      }),
    };
    const dependencies = {
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => commands),
      createStore: vi.fn(() => store),
    } as unknown as LocalBackendConnectorDependencies;
    const recordEvent = vi.fn();
    dependencies.recordEvent = recordEvent;
    dependencies.now = monotonicClock();
    const businessReady = vi.fn(() => Promise.resolve());
    vi.stubGlobal("catalystDesktop", { localBackend: { businessReady } });

    const session = await connectLocalBackend(oldBootstrap, dependencies);
    await Promise.resolve();

    expect(callOrder).toEqual([
      "hydrate",
      "connectEvents",
    ]);
    const current = vi.mocked(dependencies.createClient).mock.calls[0]![1]!;
    expect(current()).toBe(true);
    session.disconnect();
    expect(current()).toBe(false);
    expect(commands.readThread).not.toHaveBeenCalled();
    expect(store.getState().activeThreadId).toBe("thread-1");
    expect(businessReady).toHaveBeenCalledWith({
      serviceInstanceId: "service-old",
      latest: 0,
    });
    expect(recordEvent.mock.calls.map(([name, outcome]) => [name, outcome])).toEqual([
      ["rendererBootstrap", "started"],
      ["snapshotHydrate", "succeeded"],
      ["eventReplay", "succeeded"],
      ["businessReady", "started"],
      ["businessReady", "succeeded"],
      ["rendererBootstrap", "succeeded"],
    ]);
    expect(recordEvent.mock.calls).not.toContainEqual(expect.arrayContaining([
      expect.objectContaining({ serviceInstanceId: expect.anything() }),
    ]));
  });

  it("does not hydrate or publish readiness for a stale Renderer attempt", async () => {
    const store = createWorkbenchStore();
    const hydrate = vi.fn(async () => undefined);
    const recordEvent = vi.fn();
    const dependencies = {
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate,
        readThread: vi.fn(async () => undefined),
        connectEvents: vi.fn(),
      })),
      createStore: vi.fn(() => store),
      recordEvent,
    } as unknown as LocalBackendConnectorDependencies;
    const businessReady = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", { localBackend: { businessReady } });

    const session = await connectLocalBackend(oldBootstrap, dependencies, () => false);

    expect(session.store).toBe(store);
    expect(hydrate).not.toHaveBeenCalled();
    expect(businessReady).not.toHaveBeenCalled();
    expect(recordEvent.mock.calls.map(([name, outcome]) => [name, outcome])).toEqual([
      ["rendererBootstrap", "started"],
      ["rendererBootstrap", "stale"],
    ]);
  });

  it("does not let observability event sink failures replace a ready session", async () => {
    const store = createWorkbenchStore();
    const disconnect = vi.fn();
    const dependencies = {
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate: vi.fn(async () => {}),
        readThread: vi.fn(async () => {}),
        connectEvents: vi.fn((onLive?: () => void) => {
          onLive?.();
          return disconnect;
        }),
      })),
      createStore: vi.fn(() => store),
      recordEvent: () => { throw new Error("diagnostic sink unavailable"); },
    } as unknown as LocalBackendConnectorDependencies;
    vi.stubGlobal("catalystDesktop", {
      localBackend: { businessReady: () => Promise.resolve() },
    });

    const session = await connectLocalBackend(oldBootstrap, dependencies);
    await Promise.resolve();

    expect(session.store).toBe(store);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("does not publish a ready bootstrap when navigation-bound business proof fails", async () => {
    const store = createWorkbenchStore();
    const proofFailure = new Error("navigation proof unavailable");
    const recordEvent = vi.fn();
    const disconnect = vi.fn();
    const dependencies = {
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate: vi.fn(async () => {}),
        readThread: vi.fn(async () => {}),
        connectEvents: vi.fn((onLive?: () => void) => {
          onLive?.();
          return disconnect;
        }),
      })),
      createStore: vi.fn(() => store),
      recordEvent,
    } as unknown as LocalBackendConnectorDependencies;
    vi.stubGlobal("catalystDesktop", {
      localBackend: { businessReady: () => Promise.reject(proofFailure) },
    });

    await expect(connectLocalBackend(oldBootstrap, dependencies)).rejects.toBe(proofFailure);

    expect(recordEvent).toHaveBeenCalledWith(
      "businessReady",
      "failed",
      expect.objectContaining({ count: 1, durationMs: expect.any(Number) }),
    );
    expect(recordEvent).not.toHaveBeenCalledWith(
      "rendererBootstrap",
      "succeeded",
      expect.anything(),
    );
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("records event replay timeout without serializing an error or resource id", async () => {
    vi.useFakeTimers();
    const store = createWorkbenchStore();
    const disconnect = vi.fn();
    const recordEvent = vi.fn();
    const dependencies = {
      businessReadyTimeoutMs: 10,
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate: vi.fn(async () => {}),
        readThread: vi.fn(async () => {}),
        connectEvents: vi.fn(() => disconnect),
      })),
      createStore: vi.fn(() => store),
      recordEvent,
    } as unknown as LocalBackendConnectorDependencies;
    vi.stubGlobal("catalystDesktop", { localBackend: { businessReady: vi.fn() } });

    const connection = connectLocalBackend(oldBootstrap, dependencies);
    const rejected = expect(connection).rejects.toThrow(/event replay did not become ready/u);
    await vi.advanceTimersByTimeAsync(10);
    await rejected;

    expect(disconnect).toHaveBeenCalledOnce();
    expect(recordEvent).toHaveBeenCalledWith(
      "eventReplay",
      "timeout",
      expect.objectContaining({ count: 1, durationMs: expect.any(Number) }),
    );
    for (const call of recordEvent.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("service-old");
      expect(JSON.stringify(call)).not.toContain("thread-");
      expect(JSON.stringify(call)).not.toContain("event replay did not");
    }
  });

  it("fails immediately without publishing ready after terminal event compatibility failure", async () => {
    const store = createWorkbenchStore();
    const disconnect = vi.fn();
    const failure = {
      status: null,
      code: "event_schema_incompatible",
      message: "Incompatible event schema.",
      action: "Update Catalyst.",
      retryable: false,
      diagnostic: null,
    };
    const recordEvent = vi.fn();
    const dependencies = {
      businessReadyTimeoutMs: 15_000,
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate: vi.fn(async () => undefined),
        connectEvents: vi.fn((
          _onLive?: () => void,
          onTerminalFailure?: (terminal: typeof failure) => void,
        ) => {
          store.setState({ connection: "closed", failure });
          onTerminalFailure?.(failure);
          return disconnect;
        }),
      })),
      createStore: vi.fn(() => store),
      recordEvent,
    } as unknown as LocalBackendConnectorDependencies;
    const businessReady = vi.fn();
    vi.stubGlobal("catalystDesktop", { localBackend: { businessReady } });

    await expect(connectLocalBackend(oldBootstrap, dependencies)).rejects.toBe(failure);

    expect(store.getState()).toMatchObject({ connection: "closed", failure });
    expect(disconnect).toHaveBeenCalledOnce();
    expect(businessReady).not.toHaveBeenCalled();
    expect(recordEvent).toHaveBeenCalledWith(
      "eventReplay",
      "failed",
      expect.objectContaining({ count: 1, durationMs: expect.any(Number) }),
    );
    expect(recordEvent).not.toHaveBeenCalledWith(
      "eventReplay",
      "timeout",
      expect.anything(),
    );
  });

  it("records snapshot failure using enums and bounded numbers only", async () => {
    const failure = new Error("/customer/private/thread-name");
    const recordEvent = vi.fn();
    const dependencies = {
      createClient: vi.fn(() => ({})),
      createCommands: vi.fn(() => ({
        hydrate: vi.fn(async () => { throw failure; }),
        readThread: vi.fn(async () => {}),
        connectEvents: vi.fn(),
      })),
      createStore: vi.fn(createWorkbenchStore),
      recordEvent,
    } as unknown as LocalBackendConnectorDependencies;

    await expect(connectLocalBackend(oldBootstrap, dependencies)).rejects.toBe(failure);

    expect(recordEvent).toHaveBeenCalledWith(
      "snapshotHydrate",
      "failed",
      expect.objectContaining({ count: 1, durationMs: expect.any(Number) }),
    );
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain("customer/private");
  });
});

function monotonicClock(): () => number {
  let value = 0;
  return () => {
    const current = value;
    value += 10;
    return current;
  };
}
