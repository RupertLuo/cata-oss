import type { DesktopLocalBackendBootstrap } from "../../local-backend/contracts";
import {
  createLocalApiIpcFetch,
  createLocalApiIpcWebSocketFactory,
} from "../../local-backend/local-api-ipc-adapter";
import {
  createLocalApiClient,
  type LocalApiClient,
} from "../../local-backend/local-api-client";
import {
  recordBestEffortFailure,
  recordLocalApiFailure,
} from "../../platform/error-diagnostics";
import { WorkbenchCommands } from "../../state/commands";
import {
  createWorkbenchStore,
  type WorkbenchStore,
} from "../../state/workbench-store";
import {
  monotonicDurationMs,
  recordRendererObservabilityEvent,
  type RendererObservabilityName,
  type RendererObservabilityOutcome,
} from "../../platform/observability-events";

export interface WorkbenchSession {
  commands: WorkbenchCommands;
  store: WorkbenchStore;
  disconnect(): void;
}

export interface LocalBackendConnectorDependencies {
  businessReadyTimeoutMs?: number;
  createClient(bootstrap: DesktopLocalBackendBootstrap, isCurrent?: () => boolean): LocalApiClient;
  createCommands(client: LocalApiClient, store: WorkbenchStore): WorkbenchCommands;
  createStore(): WorkbenchStore;
  now?(): number;
  recordEvent?(
    name: RendererObservabilityName,
    outcome: RendererObservabilityOutcome,
    metrics?: { durationMs?: number; count?: number },
  ): void;
}

const localBackendConnectorDependencies: LocalBackendConnectorDependencies = {
  createClient: (bootstrap, isCurrent = () => true) => {
    if (bootstrap.transport === "stdio") {
      const bridge = window.catalystDesktop?.localBackend;
      if (!bridge) {
        throw new Error("Desktop Local Backend bridge is unavailable for the stdio transport.");
      }
      const currentBridge = createSessionLocalBackendBridge(bridge, isCurrent);
      return createLocalApiClient(bootstrap, {
        origin: window.location.origin,
        fetch: createLocalApiIpcFetch(currentBridge),
        websocketFactory: createLocalApiIpcWebSocketFactory(currentBridge),
        onFailure: recordLocalApiFailure,
      });
    }
    return createLocalApiClient(bootstrap, {
      origin: window.location.origin,
      onFailure: recordLocalApiFailure,
    });
  },
  createCommands: (client, store) => new WorkbenchCommands(client, store),
  createStore: createWorkbenchStore,
};

export async function connectLocalBackend(
  bootstrap: DesktopLocalBackendBootstrap,
  dependencies: LocalBackendConnectorDependencies = localBackendConnectorDependencies,
  isCurrent: () => boolean = () => true,
): Promise<WorkbenchSession> {
  const now = dependencies.now ?? (() => performance.now());
  const recordEvent = dependencies.recordEvent ?? recordRendererObservabilityEvent;
  const bootstrapStartedAt = safeNow(now);
  let live = true;
  let closeEvents: () => void = () => undefined;
  const current = () => live && isCurrent();
  const disconnect = () => { live = false; closeEvents(); };
  safeRecord(recordEvent, "rendererBootstrap", "started");
  try {
    const client = dependencies.createClient(bootstrap, current);
    const store = dependencies.createStore();
    const commands = dependencies.createCommands(client, store);
    if (!isCurrent()) return staleSession(commands, store, recordEvent, now, bootstrapStartedAt);
    await observeStage(
      recordEvent,
      now,
      "snapshotHydrate",
      1,
      () => commands.hydrate(),
    );
    if (!isCurrent()) return staleSession(commands, store, recordEvent, now, bootstrapStartedAt);
    let resolveEventsReady!: () => void;
    let rejectEventsReady!: (failure: unknown) => void;
    const eventsReady = new Promise<void>((resolve, reject) => {
      resolveEventsReady = resolve;
      rejectEventsReady = reject;
    });
    const replayStartedAt = safeNow(now);
    try {
      closeEvents = commands.connectEvents(resolveEventsReady, rejectEventsReady);
      await withBusinessReadyTimeout(
        eventsReady,
        dependencies.businessReadyTimeoutMs,
      );
      safeRecord(recordEvent, "eventReplay", "succeeded", {
        durationMs: monotonicDurationMs(replayStartedAt, safeNow(now)),
        count: 1,
      });
    } catch (error) {
      safeRecord(
        recordEvent,
        "eventReplay",
        error instanceof EventReplayTimeoutError ? "timeout" : "failed",
        {
          durationMs: monotonicDurationMs(replayStartedAt, safeNow(now)),
          count: 1,
        },
      );
      throw error;
    }
    if (!isCurrent()) {
      disconnect();
      return staleSession(commands, store, recordEvent, now, bootstrapStartedAt);
    }
    const state = store.getState();
    await publishBusinessReady({
      serviceInstanceId: bootstrap.serviceInstanceId,
      latest: state.lastSequence,
    }, recordEvent, now);
    safeRecord(recordEvent, "rendererBootstrap", "succeeded", {
      durationMs: monotonicDurationMs(bootstrapStartedAt, safeNow(now)),
      count: 1,
    });
    return { commands, store, disconnect };
  } catch (error) {
    disconnect();
    safeRecord(recordEvent, "rendererBootstrap", "failed", {
      durationMs: monotonicDurationMs(bootstrapStartedAt, safeNow(now)),
      count: 1,
    });
    throw error;
  }
}

function staleSession(
  commands: WorkbenchCommands,
  store: WorkbenchStore,
  recordEvent: NonNullable<LocalBackendConnectorDependencies["recordEvent"]>,
  now: () => number,
  bootstrapStartedAt: number,
): WorkbenchSession {
  safeRecord(recordEvent, "rendererBootstrap", "stale", {
    durationMs: monotonicDurationMs(bootstrapStartedAt, safeNow(now)),
    count: 1,
  });
  return { commands, store, disconnect: () => undefined };
}

async function withBusinessReadyTimeout(
  ready: Promise<void>,
  timeoutMs = 15_000,
): Promise<void> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(
      () => reject(new EventReplayTimeoutError()),
      timeoutMs,
    );
  });
  try {
    await Promise.race([ready, timeout]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

class EventReplayTimeoutError extends Error {
  constructor() {
    super("Local Backend event replay did not become ready in time.");
    this.name = "EventReplayTimeoutError";
  }
}

async function observeStage(
  recordEvent: NonNullable<LocalBackendConnectorDependencies["recordEvent"]>,
  now: () => number,
  name: RendererObservabilityName,
  count: number,
  operation: () => Promise<unknown>,
): Promise<void> {
  const startedAt = safeNow(now);
  try {
    await operation();
    safeRecord(recordEvent, name, "succeeded", {
      durationMs: monotonicDurationMs(startedAt, safeNow(now)),
      count,
    });
  } catch (error) {
    safeRecord(recordEvent, name, "failed", {
      durationMs: monotonicDurationMs(startedAt, safeNow(now)),
      count,
    });
    throw error;
  }
}

async function publishBusinessReady(
  proof: { serviceInstanceId: string; latest: number },
  recordEvent: NonNullable<LocalBackendConnectorDependencies["recordEvent"]>,
  now: () => number,
): Promise<void> {
  const startedAt = safeNow(now);
  safeRecord(recordEvent, "businessReady", "started");
  const publish = window.catalystDesktop?.localBackend?.businessReady;
  if (!publish) {
    safeRecord(recordEvent, "businessReady", "failed", { durationMs: 0, count: 1 });
    throw new Error("Renderer business-ready bridge is unavailable.");
  }
  try {
    await publish(proof);
    safeRecord(recordEvent, "businessReady", "succeeded", {
      durationMs: monotonicDurationMs(startedAt, safeNow(now)),
      count: 1,
    });
  } catch (error) {
    safeRecord(recordEvent, "businessReady", "failed", {
      durationMs: monotonicDurationMs(startedAt, safeNow(now)),
      count: 1,
    });
    throw error;
  }
}

function safeRecord(
  recordEvent: NonNullable<LocalBackendConnectorDependencies["recordEvent"]>,
  name: RendererObservabilityName,
  outcome: RendererObservabilityOutcome,
  metrics?: { durationMs?: number; count?: number },
): void {
  try {
    recordEvent(name, outcome, metrics);
  } catch (error) {
    // error-policy: best-effort Renderer observation cannot replace the session result
    recordBestEffortFailure("observability.renderer-session", error);
  }
}

function safeNow(now: () => number): number {
  try {
    const value = now();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

// Retired command continuations must never reach a replacement Backend through the shared IPC bridge.
export function createSessionLocalBackendBridge(
  bridge: Window["catalystDesktop"]["localBackend"],
  isCurrent: () => boolean,
): Window["catalystDesktop"]["localBackend"] {
  return {
    ...bridge,
    async request(...args: Parameters<typeof bridge.request>) {
      if (!isCurrent()) throw new Error("Local Backend session has been retired.");
      const result = await bridge.request(...args);
      if (!isCurrent()) throw new Error("Local Backend session has been retired.");
      return result;
    },
    subscribe(...args: Parameters<typeof bridge.subscribe>) {
      if (!isCurrent()) throw new Error("Local Backend session has been retired.");
      return bridge.subscribe(...args);
    },
  };
}
