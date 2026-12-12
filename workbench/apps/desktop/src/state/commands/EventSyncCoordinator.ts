import type {
  AccountSnapshot,
  EventEnvelope,
  ThreadResource,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { markFailureDiagnosticRecorded } from "../../local-backend/local-api-error";
import {
  decodeSettingsResource,
  type LocalApiClient,
} from "../../local-backend/local-api-client";
import {
  chatFoldEnabled,
  reduceWorkbenchEvent,
  type EventOutcome,
} from "../event-reducer";
import { initialMeetingState } from "../meeting/state";
import { initialBrokerReportsState } from "../research-repository/broker-reports/state";
import { initialTransferStationState } from "../transfer-station/state";
import {
  initialWorkbenchState,
  initialSelectedChannelState,
  initialAutomationSlice,
  invalidatedIntegrationState,
  type WorkbenchState,
  type WorkbenchStore,
} from "../workbench-store";
import type { ThreadHydrationToken } from "./ThreadCommands";
import {
  recordFailure,
  recordFailureHandler,
} from "../../platform/error-diagnostics";
import {
  monotonicDurationMs,
  recordRendererObservabilityEvent,
} from "../../platform/observability-events";
import {
  decodeEventEnvelope,
  EventContractError,
  threadUpdatedPayloadId,
  type ThreadUpdatedPayload,
} from "../event-contract";
import { LegacyHistoryRecovery } from "./LegacyHistoryRecovery";
import { EventFrameQueue, type EventBufferBudget } from "./EventFrameQueue";

export type { EventBufferBudget } from "./EventFrameQueue";

interface EventRuntime {
  hydrate(afterSequence?: number): Promise<void>;
  hydrateAuthoritativeThrough?(sequence: number): Promise<void>;
  invalidateHydration(options?: { preserveIntegrationReads?: boolean }): boolean;
}

interface ResyncOperation {
  readonly bufferedEvents: EventEnvelope[];
  bufferedBytes: number;
  discardBufferedEvents: boolean;
  fullResync: boolean;
  hasPending: boolean;
  nextSequence: number | undefined;
  readonly promise: Promise<void>;
  replaceIncrementalState: boolean;
  retired: boolean;
}

export const DEFAULT_EVENT_QUEUE_BUDGET: EventBufferBudget = Object.freeze({
  maxBytes: 4 * 1024 * 1024,
  maxCount: 512,
});

export const DEFAULT_RESYNC_BUFFER_BUDGET: EventBufferBudget = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxCount: 1_024,
});

const EVENT_SCHEMA_INCOMPATIBLE_FAILURE: AppFailure = Object.freeze({
  status: null,
  code: "event_schema_incompatible",
  message: "This version of Cata cannot read events from the Local Backend.",
  action: "Update Cata before continuing.",
  retryable: false,
  diagnostic: null,
});

interface EventSyncCoordinatorOptions {
  automation: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    invalidate(): void;
  };
  client: LocalApiClient;
  eventQueueBudget?: EventBufferBudget;
  integration: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    invalidateEpoch(): void;
  };
  meeting: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    hardReset(): void;
  };
  mutations: {
    invalidateAuthority(): void;
  };
  researchRepository: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    hardReset(): void;
    invalidate(): void;
  };
  resyncBufferBudget?: EventBufferBudget;
  runtime: EventRuntime;
  selectedChannel: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    hardReset(): void;
  };
  settings: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    invalidate(): void;
  };
  store: WorkbenchStore;
  threads: {
    beginHydration(threadId: string): ThreadHydrationToken;
    invalidateAllHydrations(): void;
    invalidateArchivedHydration(): void;
    invalidateHydration(threadId: string): void;
    reactToTurnLifecycle(thread: ThreadResource | undefined): void;
    refreshMissingTerminalTurn?(
      threadId: string,
      turnId: string,
      projected: ThreadResource | undefined,
    ): void;
    scheduleHydration(
      threadId: string,
      token: ThreadHydrationToken,
    ): Promise<void>;
  };
  transferStation?: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    hardReset(): void;
    invalidate(): void;
  };
  workspace: {
    acceptAppliedEvents(events: readonly EventEnvelope[]): void;
    invalidateAuthority(resetRemovals?: boolean): void;
  };
}

export class EventSyncCoordinator {
  #authoritativeReconnectBarrier: Promise<void> | null = null;
  #closeEventSubscription: (() => void) | null = null;
  #eventConnectionGeneration = 0;
  readonly #legacyHistoryRecovery: LegacyHistoryRecovery;
  #resync: ResyncOperation | null = null;
  #stopEventConnection: (() => void) | null = null;
  readonly #eventQueueBudget: EventBufferBudget;
  readonly #resyncBufferBudget: EventBufferBudget;

  constructor(private readonly options: EventSyncCoordinatorOptions) {
    this.#eventQueueBudget = validatedBudget(
      options.eventQueueBudget ?? DEFAULT_EVENT_QUEUE_BUDGET,
    );
    this.#resyncBufferBudget = validatedBudget(
      options.resyncBufferBudget ?? DEFAULT_RESYNC_BUFFER_BUDGET,
    );
    this.#legacyHistoryRecovery = new LegacyHistoryRecovery(options.store);
  }

  dismissLegacyHistoryNotice(): void {
    this.#legacyHistoryRecovery.dismiss();
  }

  acceptEvent(event: EventEnvelope): EventOutcome {
    return this.acceptEvents([event]);
  }

  acceptEvents(events: EventEnvelope[]): EventOutcome {
    const resync = this.#resync;
    if (resync && !resync.retired) {
      if (resync.discardBufferedEvents) {
        return events.length > 0 ? "applied" : "duplicate";
      }
      for (const event of events) {
        this.#legacyHistoryRecovery.acceptClaim(event);
      }
      const addedBytes = events.reduce(
        (total, event) => total + eventUtf8Bytes(event),
        0,
      );
      if (
        resync.bufferedEvents.length + events.length
          > this.#resyncBufferBudget.maxCount
        || resync.bufferedBytes + addedBytes
          > this.#resyncBufferBudget.maxBytes
      ) {
        const latest = latestSequence(events, latestSequence(resync.bufferedEvents));
        resync.bufferedEvents.length = 0;
        resync.bufferedBytes = 0;
        if (latest !== undefined) {
          this.#queueResync(resync, latest, true);
          this.options.runtime.invalidateHydration();
        }
        this.#closeEventSubscription?.();
        return events.length > 0 ? "resyncRequired" : "duplicate";
      }
      resync.bufferedEvents.push(...events);
      resync.bufferedBytes += addedBytes;
      return events.length > 0 ? "applied" : "duplicate";
    }
    return this.#applyEvents(events);
  }

  hydrate(afterSequence?: number): Promise<void> {
    return this.#legacyHistoryRecovery.hydrate(
      () => this.options.runtime.hydrate(afterSequence),
    );
  }

  resync(afterSequence?: number): Promise<void> {
    return this.#resyncWithMode(afterSequence, false);
  }

  #resyncWithMode(
    afterSequence: number | undefined,
    replaceIncrementalState: boolean,
  ): Promise<void> {
    this.options.settings.invalidate();
    this.options.transferStation?.invalidate();
    const activeResync = this.#resync;
    if (activeResync && !activeResync.retired) {
      this.#queueResync(
        activeResync,
        afterSequence,
        replaceIncrementalState,
      );
      this.options.runtime.invalidateHydration();
      return activeResync.promise;
    }
    let resolveResync!: () => void;
    let rejectResync!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveResync = resolve;
      rejectResync = reject;
    });
    const resync: ResyncOperation = {
      bufferedEvents: [],
      bufferedBytes: 0,
      discardBufferedEvents: replaceIncrementalState,
      fullResync: afterSequence === undefined,
      hasPending: true,
      nextSequence: afterSequence,
      promise,
      replaceIncrementalState,
      retired: false,
    };
    this.#resync = resync;
    const resyncStartedAt = performance.now();
    recordRendererObservabilityEvent("resync", "resync", { count: 1 });
    void (async () => {
      try {
        while (resync.hasPending) {
          const nextSequence = resync.fullResync
            ? undefined
            : resync.nextSequence;
          const replaceIncrementalState = resync.replaceIncrementalState;
          resync.fullResync = false;
          resync.hasPending = false;
          resync.nextSequence = undefined;
          resync.replaceIncrementalState = false;
          await this.#hydrateRecovery(nextSequence, replaceIncrementalState);
        }
        // Commit before this async continuation yields again. A resync queued in the next
        // microtask must create a new owner instead of appending to an already-drained loop.
        if (this.#isActiveResync(resync)) {
          recordRendererObservabilityEvent("resync", "succeeded", {
            durationMs: monotonicDurationMs(resyncStartedAt),
            count: 1,
          });
          this.#finishResync(resync, true);
          if (this.#resync === null) {
            this.#legacyHistoryRecovery.complete(true);
          }
        }
        resolveResync();
      } catch (error: unknown) {
        const terminalFailure = error;
        try {
          if (!this.#isActiveResync(resync)) {
            resolveResync();
            return;
          }
          recordRendererObservabilityEvent("resync", "failed", {
            durationMs: monotonicDurationMs(resyncStartedAt),
            count: 1,
          });
          this.#legacyHistoryRecovery.complete(false);
          this.#finishResync(resync, false);
          rejectResync(terminalFailure);
        } catch (finishError: unknown) {
          const terminalFailure = finishError;
          rejectResync(terminalFailure);
        }
      }
    })();
    return promise;
  }

  connectEvents(
    onLive?: () => void,
    onTerminalFailure?: (failure: AppFailure) => void,
  ): () => void {
    this.#stopEventConnection?.();
    const generation = ++this.#eventConnectionGeneration;
    let stopped = false;
    let liveReported = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let requiredResync: Promise<void> | null = null;
    let terminalFailure: AppFailure | null = null;
    let socket: WebSocket | undefined;
    let requestSocketClose: (() => void) | undefined;
    const isCurrent = () =>
      !stopped && generation === this.#eventConnectionGeneration;
    const eventQueue = new EventFrameQueue(
      this.#eventQueueBudget,
      isCurrent,
      (batch) => {
        this.acceptEvents(batch);
      },
    );
    const scheduleReconnect = () => {
      if (!isCurrent() || reconnectTimer !== undefined) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        connect();
      }, 500);
    };
    const terminateForCompatibility = (closeSocket: () => void) => {
      terminalFailure = EVENT_SCHEMA_INCOMPATIBLE_FAILURE;
      eventQueue.clear();
      this.#retireResync();
      this.options.store.setState({
        connection: "closed",
        failure: terminalFailure,
        resyncRequired: true,
      });
      closeSocket();
      onTerminalFailure?.(terminalFailure);
    };
    const connect = () => {
      if (!isCurrent()) return;
      this.options.store.setState((state) => ({
        connection: state.connection === "idle" ? "connecting" : "reconnecting",
      }));
      const connectedSocket = this.options.client.createEventSocket(
        this.options.store.getState().lastSequence,
      );
      socket = connectedSocket;
      let socketClosing = false;
      let socketClosed = false;
      const isOwnedSocket = () =>
        isCurrent() && !socketClosed && socket === connectedSocket;
      const isCurrentSocket = () => isOwnedSocket() && !socketClosing;
      const closeOnce = () => {
        if (socketClosing || socketClosed) return;
        socketClosing = true;
        connectedSocket.close();
      };
      requestSocketClose = closeOnce;
      this.#closeEventSubscription = closeOnce;
      connectedSocket.onopen = () => {
        if (!isCurrentSocket()) return;
        eventQueue.flush();
        const state = this.options.store.getState();
        this.options.store.setState({ connection: "live" });
        const activeResync = this.#resync;
        const recovery = activeResync && !activeResync.retired
          ? activeResync.promise
          : state.rootState === "degraded"
            ? this.resync()
            : null;
        if (recovery) {
          void this.#waitForResyncIdle(recovery).then(() => {
            if (isCurrentSocket() && !liveReported) {
              liveReported = true;
              onLive?.();
            }
          }).catch(recordFailureHandler("events.business-ready.resync"));
        } else if (!liveReported) {
          liveReported = true;
          onLive?.();
        }
      };
      connectedSocket.onmessage = (message) => {
        if (!isCurrentSocket()) return;
        if (typeof message.data !== "string") {
          requireResyncAndReconnect(closeOnce);
          return;
        }
        const bytes = utf8BytesWithin(
          message.data,
          this.#eventQueueBudget.maxBytes,
        );
        if (bytes === null) {
          terminateForCompatibility(closeOnce);
          return;
        }
        const value = safeJson(message.data);
        if (!value) {
          requireResyncAndReconnect(closeOnce);
          return;
        }
        if (
          value.kind === "resyncRequired"
          && Number.isSafeInteger(value.latest)
          && (value.latest as number) >= 0
        ) {
          const pending = this.#authoritativeResync(value.latest as number);
          trackRequiredResync(pending);
          return;
        }
        try {
          const decoded = decodeEventEnvelope(value);
          const skippedSequence = eventQueue.enqueue(decoded, bytes);
          if (skippedSequence !== undefined) {
            requireResyncAndReconnect(closeOnce, skippedSequence, true);
          }
        } catch (error: unknown) {
          if (error instanceof EventContractError && error.compatibilityFailure) {
            terminateForCompatibility(closeOnce);
            return;
          }
          const recoverySequence = error instanceof EventContractError
            ? error.recoverySequence
            : undefined;
          requireResyncAndReconnect(
            closeOnce,
            recoverySequence,
          );
        }
      };
      connectedSocket.onclose = () => {
        if (!isOwnedSocket()) return;
        socketClosing = true;
        socketClosed = true;
        if (this.#closeEventSubscription === closeOnce) {
          this.#closeEventSubscription = null;
        }
        eventQueue.clear();
        if (terminalFailure) {
          this.options.store.setState({ connection: "closed" });
          return;
        }
        const activeResync = this.#resync;
        const pending = requiredResync
          ?? this.#authoritativeReconnectBarrier
          ?? (activeResync && !activeResync.retired ? activeResync.promise : null);
        this.options.store.setState({
          connection: "reconnecting",
          ...(pending ? {} : { rootState: "degraded" as const }),
        });
        if (pending) {
          void pending.then(connect, scheduleReconnect);
        } else {
          scheduleReconnect();
        }
      };
      connectedSocket.onerror = () => {
        if (isCurrentSocket()) closeOnce();
      };
    };
    const trackRequiredResync = (pending: Promise<void>) => {
      requiredResync = pending;
      void pending.finally(() => {
        if (requiredResync === pending) requiredResync = null;
      }).catch(recordFailureHandler("events.sync.cleanup"));
    };
    const requireResyncAndReconnect = (
      closeSocket: () => void,
      afterSequence?: number,
      replaceIncrementalState = false,
    ) => {
      if (!isCurrent()) return;
      eventQueue.clear();
      const pending = replaceIncrementalState && afterSequence !== undefined
        ? this.#authoritativeResync(afterSequence)
        : this.resync(afterSequence);
      trackRequiredResync(pending);
      closeSocket();
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      const ownedCurrentConnection =
        generation === this.#eventConnectionGeneration;
      if (ownedCurrentConnection) {
        this.#eventConnectionGeneration += 1;
        this.#stopEventConnection = null;
        this.#closeEventSubscription = null;
        this.#retireResync();
        this.#legacyHistoryRecovery.abandonConnection();
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      eventQueue.clear();
      requestSocketClose?.();
      if (ownedCurrentConnection) {
        this.options.store.setState({ connection: "closed" });
      }
    };
    this.#stopEventConnection = stop;
    connect();
    return stop;
  }

  acceptAccountMutation(
    previous: AccountSnapshot,
    account: AccountSnapshot,
  ): void {
    const identityChanged =
      accountIdentity(previous) !== accountIdentity(account);
    if (identityChanged || account.access !== "active") {
      this.options.threads.invalidateAllHydrations();
    }
    this.options.runtime.invalidateHydration();
    this.options.automation.invalidate();
    if (identityChanged || account.access !== "active") {
      this.#legacyHistoryRecovery.clear();
      this.options.transferStation?.hardReset();
      this.options.researchRepository.hardReset();
      this.options.selectedChannel.hardReset();
      this.options.meeting.hardReset();
      this.options.mutations.invalidateAuthority();
      this.options.integration.invalidateEpoch();
      this.options.workspace.invalidateAuthority();
      this.options.store.setState((state) => ({
        ...clearAccountPrivateProjection(),
        ...invalidatedIntegrationState(),
        ...clearAutomationState(),
        ...authorityFields(clearAuthority(state)),
        account,
        legacyHistoryNotice: false,
        rootState: accountState(account),
      }));
    }
  }

  #applyEvents(
    events: EventEnvelope[],
    recoveryHydration: "none" | "succeeded" | "failed" = "none",
  ): EventOutcome {
    const {
      automation,
      integration,
      meeting,
      researchRepository,
      runtime,
      selectedChannel,
      settings,
      store,
      threads,
      workspace,
    } = this.options;
    const initial = store.getState();
    const foreignServiceEvent =
      initial.serviceInstanceId === null
        ? undefined
        : events.find(
            (event) =>
              event.serviceInstanceId !== initial.serviceInstanceId,
          );
    if (foreignServiceEvent) {
      this.#legacyHistoryRecovery.clear();
      settings.invalidate();
      automation.invalidate();
      selectedChannel.hardReset();
      researchRepository.hardReset();
      this.options.transferStation?.hardReset();
      meeting.hardReset();
      store.setState({
        ...clearCatalogState(),
        settings: null,
        savingSettings: false,
        settingsFailure: null,
        runtimeDiagnostics: null,
        refreshingRuntimeDiagnostics: false,
        runtimeDiagnosticsFailure: null,
        ...clearAutomationState(),
        selectedChannel: initialSelectedChannelState(),
        meeting: initialMeetingState(),
        resyncRequired: true,
      });
      void this.resync()
        .catch(recordFailureHandler("events.resync.foreign-service"));
      return "resyncRequired";
    }
    let next = initial;
    let outcome: EventOutcome = "duplicate";
    let resyncAt: number | null = null;
    const appliedEvents: EventEnvelope[] = [];
    const unarchivedThreadTokens =
      new Map<string, ThreadHydrationToken>();
    for (const event of events) {
      const previousSequence = next.lastSequence;
      const previousIdentity = accountIdentity(next.account);
      const previousAccountIdentity = previousIdentity;
      const result = reduceWorkbenchEvent(next, event);
      next = result.state;
      if (result.outcome === "applied") appliedEvents.push(event);
      if (result.outcome === "applied" && event.kind === "thread.updated") {
        const payload = event.payload as ThreadUpdatedPayload;
        const threadId = threadUpdatedPayloadId(payload);
        if ("threadId" in payload) {
          const projected = next.threads[payload.threadId];
          const terminal = projected?.turns.find((turn) => turn.id === payload.turnId);
          if (!terminal || terminal.state === "inProgress") {
            threads.refreshMissingTerminalTurn?.(
              payload.threadId,
              payload.turnId,
              projected,
            );
          }
        } else {
          threads.reactToTurnLifecycle(next.threads[threadId]);
        }
      } else if (
        result.outcome === "applied"
        && chatFoldEnabled()
        && (
          event.kind === "turn/started"
          || event.kind === "turn/completed"
          || event.kind === "item/completed"
        )
      ) {
        const threadId = (event.payload as { threadId?: string }).threadId;
        if (threadId) {
          threads.reactToTurnLifecycle(next.threads[threadId]);
        }
      }
      if (result.outcome !== "duplicate") outcome = result.outcome;
      if (result.outcome === "applied" && event.kind === "account.updated") {
        const payload = event.payload as AccountSnapshot;
        settings.invalidate();
        const identityChanged =
          previousIdentity !== accountIdentity(payload);
        if (payload.access !== "active") {
          threads.invalidateArchivedHydration();
        }
        if (identityChanged || payload.access !== "active") {
          this.#legacyHistoryRecovery.clear();
          next = { ...next, legacyHistoryNotice: false };
          threads.invalidateAllHydrations();
          this.options.transferStation?.hardReset();
          researchRepository.hardReset();
          this.options.mutations.invalidateAuthority();
          next = { ...next, ...clearCatalogState() };
          automation.invalidate();
          selectedChannel.hardReset();
          meeting.hardReset();
          next = {
            ...next,
            ...clearAutomationState(),
            selectedChannel: initialSelectedChannelState(),
            meeting: initialMeetingState(),
          };
          if (identityChanged && payload.access === "active") {
            resyncAt = event.sequence;
          }
        }
        if (accountIdentity(payload) !== previousAccountIdentity) {
          integration.invalidateEpoch();
          workspace.invalidateAuthority();
          next = clearProductAuthority(clearAuthority(next));
        }
      }
      if (result.outcome === "applied" && event.kind === "legacyHistory.claimed") {
        if (
          recoveryHydration !== "failed"
          && this.#legacyHistoryRecovery.acceptClaim(
            event,
            next,
            previousSequence,
          )
        ) {
          if (recoveryHydration === "none") resyncAt = event.sequence;
        }
      }
      if (result.outcome === "applied" && event.kind === "settings.updated") {
        decodeSettingsResource(event.payload);
      }
      if (result.outcome === "applied" && event.kind === "thread.unarchived") {
        threads.invalidateArchivedHydration();
        const payload = event.payload as { threadId?: string };
        if (payload.threadId) {
          unarchivedThreadTokens.set(
            payload.threadId,
            threads.beginHydration(payload.threadId),
          );
        }
      }
      if (result.outcome === "applied" && event.kind === "thread.archived") {
        threads.invalidateArchivedHydration();
        const payload = event.payload as { threadId?: string };
        if (payload.threadId) {
          threads.invalidateHydration(payload.threadId);
          unarchivedThreadTokens.delete(payload.threadId);
        }
      }
      if (result.outcome === "resyncRequired") {
        workspace.invalidateAuthority();
        next = clearAuthorityPreservingDrafts(
          event.kind === "account.updated"
            ? { ...next, ...clearCatalogState() }
            : next,
        );
        resyncAt = event.sequence;
        break;
      }
      if (
        result.outcome === "applied"
        && event.kind === "runtime.resyncRequired"
      ) {
        resyncAt = event.sequence;
        break;
      }
    }
    if (next !== initial) {
      const hydrateInterrupted = runtime.invalidateHydration({ preserveIntegrationReads: true });
      store.setState(next, true);
      if (resyncAt !== null) {
        this.#recoverAfterEvents(resyncAt, "events.resync.sequence");
      } else if (hydrateInterrupted) {
        void this.resync(next.lastSequence)
          .catch(recordFailureHandler("events.resync.interrupted-hydration"));
      } else {
        workspace.acceptAppliedEvents(appliedEvents);
        settings.acceptAppliedEvents(appliedEvents);
        selectedChannel.acceptAppliedEvents(appliedEvents);
        researchRepository.acceptAppliedEvents(appliedEvents);
        this.options.transferStation?.acceptAppliedEvents(appliedEvents);
        meeting.acceptAppliedEvents(appliedEvents);
        automation.acceptAppliedEvents(appliedEvents);
      }
    } else if (resyncAt !== null) {
      this.#recoverAfterEvents(resyncAt, "events.resync.pending");
    } else {
      workspace.acceptAppliedEvents(appliedEvents);
      settings.acceptAppliedEvents(appliedEvents);
      selectedChannel.acceptAppliedEvents(appliedEvents);
      researchRepository.acceptAppliedEvents(appliedEvents);
      this.options.transferStation?.acceptAppliedEvents(appliedEvents);
      meeting.acceptAppliedEvents(appliedEvents);
      automation.acceptAppliedEvents(appliedEvents);
    }
    if (resyncAt === null) {
      integration.acceptAppliedEvents(appliedEvents);
      for (const [threadId, token] of unarchivedThreadTokens) {
        void threads.scheduleHydration(threadId, token);
      }
    }
    return outcome;
  }

  #recoverAfterEvents(
    afterSequence: number,
    failureOperation: string,
  ): void {
    void this.#authoritativeResync(afterSequence)
      .catch(recordFailureHandler(failureOperation));
  }

  #finishResync(resync: ResyncOperation, hydrationSucceeded: boolean): void {
    if (!this.#isActiveResync(resync)) return;
    const buffered = resync.bufferedEvents;
    this.#resync = null;
    if (!resync.discardBufferedEvents && buffered.length > 0) {
      buffered.sort((left, right) => left.sequence - right.sequence);
      this.#applyEvents(
        buffered,
        hydrationSucceeded ? "succeeded" : "failed",
      );
    }
  }

  #retireResync(): void {
    const resync = this.#resync;
    if (resync) {
      resync.retired = true;
      resync.hasPending = false;
      resync.bufferedEvents.length = 0;
      resync.bufferedBytes = 0;
    }
    this.#resync = null;
    this.options.runtime.invalidateHydration();
  }

  #isActiveResync(resync: ResyncOperation): boolean {
    return !resync.retired && this.#resync === resync;
  }

  #hydrateRecovery(
    afterSequence?: number,
    replaceIncrementalState = false,
  ): Promise<void> {
    return this.#legacyHistoryRecovery.hydrate(
      () => replaceIncrementalState && afterSequence !== undefined
        ? this.options.runtime.hydrateAuthoritativeThrough?.(afterSequence)
          ?? this.options.runtime.hydrate(afterSequence)
        : this.options.runtime.hydrate(afterSequence),
    );
  }

  #authoritativeResync(afterSequence: number): Promise<void> {
    const closeSubscription = this.#closeEventSubscription;
    if (!closeSubscription) {
      const recovery = this.#resyncWithMode(afterSequence, true);
      const activeResync = this.#resync;
      if (activeResync && !activeResync.retired) {
        activeResync.discardBufferedEvents = false;
      }
      return recovery;
    }
    let resolveBarrier!: () => void;
    let rejectBarrier!: (error: unknown) => void;
    const barrier = new Promise<void>((resolve, reject) => {
      resolveBarrier = resolve;
      rejectBarrier = reject;
    });
    void barrier.catch(
      recordFailureHandler("events.authoritative-reconnect-barrier"),
    );
    this.#authoritativeReconnectBarrier = barrier;
    closeSubscription();
    const recovery = this.#resyncWithMode(afterSequence, true);
    const clearBarrier = () => {
      if (this.#authoritativeReconnectBarrier === barrier) {
        this.#authoritativeReconnectBarrier = null;
      }
    };
    void recovery.then(
      () => {
        clearBarrier();
        resolveBarrier();
      },
      (error: unknown) => {
        clearBarrier();
        recordFailure("events.authoritative-resync.recovery", error);
        markFailureDiagnosticRecorded(error);
        rejectBarrier(error);
      },
    );
    return recovery;
  }

  #queueResync(
    resync: ResyncOperation,
    afterSequence: number | undefined,
    replaceIncrementalState: boolean,
  ): void {
    resync.hasPending = true;
    if (afterSequence === undefined) {
      resync.fullResync = true;
      resync.nextSequence = undefined;
    } else if (!resync.fullResync) {
      resync.nextSequence = resync.nextSequence === undefined
        ? afterSequence
        : Math.max(resync.nextSequence, afterSequence);
    }
    resync.replaceIncrementalState ||= replaceIncrementalState;
    if (replaceIncrementalState) {
      resync.discardBufferedEvents = true;
      resync.bufferedEvents.length = 0;
      resync.bufferedBytes = 0;
    }
  }

  async #waitForResyncIdle(initial: Promise<void>): Promise<void> {
    let pending = initial;
    while (true) {
      await pending;
      // Let a resync queued at the prior owner's completion boundary publish its owner before
      // business-ready is reported. Each newly observed owner is then followed to its terminal
      // state, so readiness describes the current generation rather than the first recovery only.
      await Promise.resolve();
      const active = this.#resync;
      if (!active || active.retired) return;
      pending = active.promise;
    }
  }
}

function clearCatalogResources(): Pick<
  WorkbenchState,
  | "providerCatalog"
  | "credentials"
  | "catalogStatus"
  | "catalogFailure"
  | "selectedModelId"
> {
  return {
    providerCatalog: null,
    credentials: [],
    catalogStatus: "idle",
    catalogFailure: null,
    selectedModelId: null,
  };
}

function clearCatalogState(): Pick<
  WorkbenchState,
  | keyof ReturnType<typeof clearCatalogResources>
  | "credentialMutationByProvider"
> {
  return {
    ...clearCatalogResources(),
    credentialMutationByProvider: {},
  };
}

function clearAutomationState(): Pick<WorkbenchState, "automation"> {
  return { automation: initialAutomationSlice };
}

function clearAccountPrivateProjection(): Partial<WorkbenchState> {
  const initial = initialWorkbenchState();
  return {
    accountUsage: null,
    capabilities: initial.capabilities,
    providerCatalog: initial.providerCatalog,
    credentials: initial.credentials,
    catalogStatus: initial.catalogStatus,
    catalogFailure: initial.catalogFailure,
    selectedModelId: initial.selectedModelId,
    credentialMutationByProvider: initial.credentialMutationByProvider,
    threads: initial.threads,
    threadOrder: initial.threadOrder,
    threadMetadata: initial.threadMetadata,
    archivedThreads: initial.archivedThreads,
    archivedThreadOrder: initial.archivedThreadOrder,
    archivedThreadsFailure: initial.archivedThreadsFailure,
    activeThreadId: initial.activeThreadId,
    projects: initial.projects,
    projectOrder: initial.projectOrder,
    tasksByProject: initial.tasksByProject,
    placements: initial.placements,
    activeProjectId: initial.activeProjectId,
    draftPlacement: initial.draftPlacement,
    placementMovingThreadIds: initial.placementMovingThreadIds,
    placementFailure: initial.placementFailure,
    interactions: initial.interactions,
    compactingThreadIds: initial.compactingThreadIds,
    contextUsageByThread: initial.contextUsageByThread,
    autoCompactSettings: initial.autoCompactSettings,
    savingAutoCompactSettings: initial.savingAutoCompactSettings,
    settings: initial.settings,
    savingSettings: initial.savingSettings,
    settingsFailure: initial.settingsFailure,
    runtimeDiagnostics: initial.runtimeDiagnostics,
    refreshingRuntimeDiagnostics: initial.refreshingRuntimeDiagnostics,
    runtimeDiagnosticsFailure: initial.runtimeDiagnosticsFailure,
    meetingTranscription: initial.meetingTranscription,
    meeting: initial.meeting,
    selectedChannel: initial.selectedChannel,
    researchRepository: initial.researchRepository,
    transferStation: initial.transferStation,
    historyRerunBySource: initial.historyRerunBySource,
  };
}

function accountState(account: AccountSnapshot): WorkbenchState["rootState"] {
  return account.access === "active" ? "ready" : account.access;
}

function clearAuthority(state: WorkbenchState): WorkbenchState {
  return {
    ...state,
    filePagesByRoot: {},
    fileSearchByRoot: {},
    fileInvalidationsByRoot: {},
    fileRefreshVersionsByRoot: {},
  };
}

function clearProductAuthority(state: WorkbenchState): WorkbenchState {
  return {
    ...state,
    researchRepository: { brokerReports: initialBrokerReportsState() },
    transferStation: initialTransferStationState(),
  };
}

function clearAuthorityPreservingDrafts(
  state: WorkbenchState,
): WorkbenchState {
  return clearAuthority(state);
}

function authorityFields(state: WorkbenchState): Pick<
  WorkbenchState,
  | "filePagesByRoot"
  | "fileSearchByRoot"
  | "fileInvalidationsByRoot"
  | "fileRefreshVersionsByRoot"
> {
  return {
    filePagesByRoot: state.filePagesByRoot,
    fileSearchByRoot: state.fileSearchByRoot,
    fileInvalidationsByRoot: state.fileInvalidationsByRoot,
    fileRefreshVersionsByRoot: state.fileRefreshVersionsByRoot,
  };
}

function accountIdentity(account: AccountSnapshot): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function safeJson(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null;
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value);
}

function validatedBudget(budget: EventBufferBudget): EventBufferBudget {
  if (
    !Number.isSafeInteger(budget.maxBytes)
    || budget.maxBytes <= 0
    || !Number.isSafeInteger(budget.maxCount)
    || budget.maxCount <= 0
  ) throw new TypeError("Event buffer budgets must be positive safe integers.");
  return budget;
}

function utf8BytesWithin(value: string, limit: number): number | null {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else if (
      codeUnit >= 0xd800
      && codeUnit <= 0xdbff
      && index + 1 < value.length
      && value.charCodeAt(index + 1) >= 0xdc00
      && value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
    if (bytes > limit) return null;
  }
  return bytes;
}

function eventUtf8Bytes(event: EventEnvelope): number {
  try {
    const encoded = JSON.stringify(event);
    if (encoded === undefined) return Number.MAX_SAFE_INTEGER;
    return utf8BytesWithin(encoded, Number.MAX_SAFE_INTEGER)
      ?? Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function latestSequence(
  events: readonly EventEnvelope[],
  initial?: number,
): number | undefined {
  let latest = initial;
  for (const event of events) {
    latest = latest === undefined ? event.sequence : Math.max(latest, event.sequence);
  }
  return latest;
}
