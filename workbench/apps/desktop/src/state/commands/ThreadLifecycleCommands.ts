// Boundary: Renderer command owner for generic Thread lifecycle; feature-reserved starts stay in Local Backend APIs.

import type {
  PlacementResource,
  ReasoningEffort,
  ThreadHistoryPageResource,
  ThreadResource,
  ThreadStartRequest,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  recordBestEffortFailure,
  recordBestEffortFailureOrNullHandler,
  recordFailure,
} from "../../platform/error-diagnostics";
import {
  isReservedModel,
  reconcileSelectedModel,
  removeActiveThread,
  selectReadyModel,
} from "../workbench-store";
import { reconcileThreadResource } from "../thread-reconcile";
import { selectPptProModels } from "../ppt-pro-models";
import type { CommandContext } from "./command-context";

// Retirements are rare and the signal is only needed until each holder has observed it; keep the
// tail bounded so a long session cannot grow this list without limit.
const RETIRED_THREAD_MEMORY = 50;

function withRetiredThread(retiredThreadIds: string[], threadId: string): string[] {
  return [...retiredThreadIds, threadId].slice(-RETIRED_THREAD_MEMORY);
}
import { MutationAuthorityChangedError } from "./mutation-coordinator";
import { opaqueMutationIntent } from "./mutation-intent";
import { toCommandFailure } from "./command-failure";
import { listAllThreadMetadata, listAllThreads } from "./thread-list-pagination";

export interface ThreadHydrationToken {
  readonly epoch: object;
}

interface ThreadLifecycleOptions {
  onThreadMetadataChanged?(): void;
  acceptPlacementReadFailure?(threadId: string, error: unknown): void;
  acceptPlacementReadSuccess?(threadId: string): void;
  acceptWorkspaceMutationCommit?(): void;
  projectIdForThread(threadId: string): string | null;
}

interface PendingOpen {
  authority: object;
  promise: Promise<ThreadResource>;
}

export class ThreadLifecycleCommands {
  #openEpoch: object = {};
  #readEpoch: object = {};
  readonly #pendingHydrations =
    new Map<ThreadHydrationToken, Promise<void>>();
  readonly #pendingOpens = new Map<string, PendingOpen>();
  readonly #hydrationTokens = new Map<string, ThreadHydrationToken>();
  readonly #olderHistoryOwners = new Map<string, object>();
  readonly #terminalRefreshes = new Map<string, Promise<void>>();
  readonly #publishedHydrationFailures = new Map<string, AppFailure>();
  #hydrationEpoch: object = {};
  #archivedHydrationToken: object | null = null;
  #archivedListLoaded = false;
  #archivedListRefresh: Promise<void> | null = null;
  #archivedListDirty = false;

  constructor(
    private readonly context: CommandContext,
    private readonly options: ThreadLifecycleOptions,
  ) {}

  async hydrateArchivedThreads(): Promise<void> {
    const token = {};
    this.#archivedHydrationToken = token;
    try {
      const threads = await listAllThreads(this.context.client, true);
      if (this.#archivedHydrationToken !== token) return;
      const threadIds = threads.data.map((thread) => thread.id);
      // error-policy: best-effort archived history remains authoritative without optional display metadata
      const metadata = await listAllThreadMetadata(this.context.client, threadIds)
        .catch(recordBestEffortFailureOrNullHandler("local-api.listThreadMetadata"));
      if (this.#archivedHydrationToken !== token) return;
      this.#archivedListLoaded = true;
      this.context.store.setState((state) => {
        const archivedThreads = threads.data.filter((thread) => !state.threads[thread.id]);
        return {
          archivedThreads: Object.fromEntries(
            archivedThreads.map((thread) => {
              const previous = state.archivedThreads[thread.id];
              return [
                thread.id,
                previous
                  ? { ...thread, turns: previous.turns }
                  : { ...thread, turns: [] },
              ] as const;
            }),
          ),
          archivedThreadOrder: archivedThreads.map((thread) => thread.id),
          archivedThreadsFailure: null,
          ...(metadata
            ? {
                threadMetadata: {
                  ...state.threadMetadata,
                  ...Object.fromEntries(
                    metadata.data.map((item) => [item.threadId, item]),
                  ),
                },
              }
            : {}),
        };
      });
    } catch (error) {
      // A newer attempt owns the archived list and reports its own outcome.
      if (this.#archivedHydrationToken !== token) return;
      // error-policy: archived-list failures surface scoped to the archived view, keeping the
      // global failure channel reserved for conversation hydration
      recordFailure("thread.archived-list.hydrate", error);
      this.context.store.setState({
        archivedThreadsFailure: toCommandFailure(error, {
          code: "archived_threads_unavailable",
          message: "The archived conversation list could not be loaded.",
          action: "Reopen the archived view to retry.",
        }),
      });
    }
  }

  async startThread(
    request: ThreadStartRequest,
    options: { activate?: boolean } = {},
  ): Promise<ThreadResource> {
    // Feature-reserved models cannot enter through this generic Renderer path.
    // Dedicated product APIs let Local Backend bind model, Skill, source, and policy atomically.
    const selection = selectReadyModel(this.context.store.getState(), request.model);
    if (
      !selection
      || request.modelProvider !== selection.modelProvider
    ) {
      throw modelUnavailable();
    }
    const requestId = this.context.requestId("thread");
    const startedThread = await this.context.mutations.mutation({
      scope: `thread.start:${requestId}`,
      initialRequestId: requestId,
      prefix: "thread",
      operation: (id) => this.context.client.startThread(request, id),
    });
    const thread = request.reasoningEffort
      ? { ...startedThread, reasoningEffort: request.reasoningEffort }
      : startedThread;
    const activate = options.activate ?? true;
    this.context.store.setState((state) => ({
      threads: { ...state.threads, [thread.id]: thread },
      threadOrder: [
        thread.id,
        ...state.threadOrder.filter((id) => id !== thread.id),
      ],
      placements: {
        ...state.placements,
        [thread.id]: {
          threadId: thread.id,
          target: request.initialPlacement,
          revision: request.initialPlacement.type === "temporary" ? 0 : 1,
          updatedAt: Date.now(),
        },
      },
      activeProjectId: activate
        ? request.initialPlacement.type === "temporary"
          ? null
          : request.initialPlacement.projectId
        : state.activeProjectId,
      activeThreadId: activate ? thread.id : state.activeThreadId,
      selectedModelId: activate
        ? selectReadyModel(state, thread.model ?? request.model)?.modelId
          ?? state.selectedModelId
        : state.selectedModelId,
    }));
    this.options.acceptWorkspaceMutationCommit?.();
    return thread;
  }

  async renameThread(
    threadId: string,
    name: string,
  ): Promise<ThreadResource> {
    const before = this.context.store.getState().threads[threadId];
    if (before) {
      this.context.store.setState((state) => ({
        threads: { ...state.threads, [threadId]: { ...before, name } },
      }));
    }
    try {
      const thread = await this.#mutation(
        `thread.rename:${threadId}`,
        "thread-rename",
        async (requestId) => {
          await this.context.client.renameThread(threadId, name, requestId);
          return this.context.client.readThread(threadId);
        },
        opaqueMutationIntent(name),
      );
      this.context.store.setState((state) => ({
        threads: { ...state.threads, [thread.id]: thread },
        threadOrder: state.threadOrder.includes(thread.id)
          ? state.threadOrder
          : [thread.id, ...state.threadOrder],
      }));
      return thread;
    } catch (error) {
      this.context.store.setState((state) => (
        state.threads[threadId]?.name === name && before
          ? { threads: { ...state.threads, [threadId]: before } }
          : {}
      ));
      throw error;
    }
  }

  async updateThreadModel(
    threadId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort,
    options: { canCommit?: () => boolean } = {},
  ): Promise<ThreadResource> {
    const current = this.context.store.getState();
    const selection = current.threads[threadId]?.threadSource === "catalyst:ppt-pro"
      ? selectPptProModels(current).find((model) => model.modelId === modelId)
      : selectReadyModel(current, modelId);
    if (!selection) throw modelUnavailable();
    const thread = await this.context.mutations.intentMutation({
      canCommit: options.canCommit,
      family: `thread.model:${threadId}`,
      intent: JSON.stringify([selection.modelProvider, selection.modelId, reasoningEffort]),
      prefix: "thread-model",
      operation: (requestId) =>
        this.context.client.updateThreadModel(
          threadId,
          modelId,
          reasoningEffort,
          requestId,
        ),
      publishError: false,
    });
    this.upsertThread(thread, false);
    this.context.store.setState((state) => {
      if (!state.contextUsageByThread[threadId]) return {};
      const contextUsageByThread = { ...state.contextUsageByThread };
      delete contextUsageByThread[threadId];
      return { contextUsageByThread };
    });
    return thread;
  }

  async updateThreadReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<ThreadResource> {
    const thread = await this.context.mutations.intentMutation({
      family: `thread.reasoning-effort:${threadId}`,
      intent: reasoningEffort,
      prefix: "thread-reasoning-effort",
      operation: (requestId) =>
        this.context.client.updateThreadReasoningEffort(
          threadId,
          reasoningEffort,
          requestId,
        ),
    });
    this.upsertThread(thread, false);
    return thread;
  }

  async setThreadPinned(threadId: string, pinned: boolean): Promise<void> {
    const before = this.context.store.getState().threadMetadata[threadId];
    this.context.store.setState((state) => ({
      threadMetadata: {
        ...state.threadMetadata,
        [threadId]: { ...before, threadId, pinned },
      },
    }));
    try {
      const metadata = await this.#mutation(
        `thread.pin:${threadId}`,
        "thread-pin",
        (requestId) =>
          this.context.client.setThreadPinned(threadId, pinned, requestId),
        String(pinned),
      );
      this.context.store.setState((state) => ({
        threadMetadata: { ...state.threadMetadata, [threadId]: metadata },
      }));
    } catch (error) {
      this.context.store.setState((state) => {
        if (state.threadMetadata[threadId]?.pinned !== pinned) return {};
        return {
          threadMetadata: before
            ? { ...state.threadMetadata, [threadId]: before }
            : Object.fromEntries(
              Object.entries(state.threadMetadata).filter(([id]) => id !== threadId),
            ),
        };
      });
      throw error;
    }
  }

  async archiveThread(threadId: string): Promise<void> {
    this.invalidateArchivedHydration();
    const before = this.context.store.getState();
    const thread = before.threads[threadId];
    if (!thread) return;
    this.context.store.setState((state) => removeActiveThread(state, threadId), true);
    try {
      await this.#mutation(
        `thread.archive:${threadId}`,
        "thread-archive",
        (requestId) =>
          this.context.client.archiveThread(threadId, requestId),
        "archived",
        `thread.archive-state:${threadId}`,
      );
    } catch (error) {
      this.context.store.setState((state) => {
        if (state.threads[threadId]) return state;
        return {
          ...state,
          threads: { ...state.threads, [threadId]: thread },
          threadOrder: before.threadOrder.includes(threadId)
            ? before.threadOrder
            : [threadId, ...state.threadOrder],
          threadMetadata: before.threadMetadata[threadId]
            ? { ...state.threadMetadata, [threadId]: before.threadMetadata[threadId] }
            : state.threadMetadata,
          placements: before.placements[threadId]
            ? { ...state.placements, [threadId]: before.placements[threadId] }
            : state.placements,
          activeThreadId: state.activeThreadId ?? before.activeThreadId,
        };
      }, true);
      throw error;
    }
    this.invalidateHydration(threadId);
    // Archiving is the customer retiring the task. Only record it once the mutation committed, so a
    // rejected archive that rolls back to the active list keeps whatever work the task still holds.
    this.context.store.setState((state) => ({
      retiredThreadIds: withRetiredThread(state.retiredThreadIds, threadId),
    }));
    this.#refreshArchivedListAfterMutation();
  }

  async unarchiveThread(threadId: string): Promise<ThreadResource> {
    this.invalidateArchivedHydration();
    const token = this.beginHydration(threadId);
    let thread: ThreadResource;
    try {
      thread = await this.#mutation(
        `thread.unarchive:${threadId}`,
        "thread-unarchive",
        (requestId) =>
          this.context.client.unarchiveThread(threadId, requestId),
        "active",
        `thread.archive-state:${threadId}`,
      );
    } catch (error) {
      this.#finishHydration(threadId, token);
      throw error;
    }
    if (!this.#isCurrentHydration(threadId, token)) return thread;
    this.context.store.setState((state) => {
      const archivedThreads = { ...state.archivedThreads };
      delete archivedThreads[threadId];
      return {
        archivedThreads,
        archivedThreadOrder: state.archivedThreadOrder.filter(
          (id) => id !== threadId,
        ),
      };
    });
    this.upsertThread(thread, false);
    this.#refreshArchivedListAfterMutation();
    try {
      await this.#hydrateThreadDetails(thread, token);
      if (this.#isCurrentHydration(threadId, token)) {
        this.#clearHydrationFailure(threadId);
      }
    } catch (error) {
      recordFailure("thread.hydration.unarchive", error);
      if (this.#isCurrentHydration(threadId, token)) {
        this.#publishHydrationFailure(threadId, error);
        throw error;
      }
    } finally {
      this.#finishHydration(threadId, token);
    }
    return thread;
  }

  async readThread(
    threadId: string,
    options: { activate?: boolean; canCommit?: () => boolean } = {},
  ): Promise<ThreadResource> {
    const readEpoch = this.#readEpoch;
    const authority = this.context.mutations.captureAuthority();
    const thread = await this.context.client.readThread(threadId);
    if (
      readEpoch !== this.#readEpoch
      || !this.context.mutations.authorityIsCurrent(authority)
      || !(options.canCommit?.() ?? true)
    ) throw new MutationAuthorityChangedError();
    this.upsertThread(thread, options.activate ?? true);
    return thread;
  }

  openThread(threadId: string): Promise<ThreadResource> {
    const pending = this.#pendingOpens.get(threadId);
    if (pending) {
      pending.authority = this.#openEpoch;
      return pending.promise;
    }
    const state = this.context.store.getState();
    const cached = state.threads[threadId];
    const cachedHistory = state.threadHistoryByThread[threadId];
    // A history status is written only after the authoritative first page has been accepted.
    // Keep that page in the workbench store when navigating away and back; live events and
    // runtime resyncs update or invalidate the same projection when it is no longer current.
    if (cached && cachedHistory) {
      this.upsertThread(cached, true);
      this.#clearHydrationFailure(threadId);
      // Reopening retries earlier history, exactly as an authoritative first page would.
      if (cachedHistory.failure) {
        this.context.store.setState((current) => {
          const latest = current.threadHistoryByThread[threadId];
          if (!latest?.failure) return {};
          return {
            threadHistoryByThread: {
              ...current.threadHistoryByThread,
              [threadId]: { ...latest, failure: null },
            },
          };
        });
      }
      // A retired model still has to migrate on reopen: the first open can land before the
      // provider catalog is ready, and that attempt leaves the thread on the retired model.
      const authority = this.#openEpoch;
      return this.#migrateRetiredThreadModel(
        cached,
        () => authority === this.#openEpoch,
      );
    }
    const entry = { authority: this.#openEpoch } as PendingOpen;
    const canCommit = () => entry.authority === this.#openEpoch;
    const operation = this.#openThread(threadId, canCommit).finally(() => {
      if (this.#pendingOpens.get(threadId) === entry) {
        this.#pendingOpens.delete(threadId);
      }
    });
    entry.promise = operation;
    this.#pendingOpens.set(threadId, entry);
    return operation;
  }

  async #openThread(
    threadId: string,
    canCommit: () => boolean,
  ): Promise<ThreadResource> {
    const token = this.beginHydration(threadId);
    try {
      let page: ThreadHistoryPageResource;
      try {
        page = await this.#readThreadHistoryPage(threadId, canCommit);
      } catch (error) {
        if (!(error instanceof LocalApiError) || error.code !== "runtime_timeout") throw error;
        page = await this.#readThreadHistoryPage(threadId, canCommit);
      }
      if (!this.#isCurrentHydration(threadId, token) || !canCommit()) {
        throw new MutationAuthorityChangedError();
      }
      this.#acceptFirstHistoryPage(page, false);
      this.#clearHydrationFailure(threadId);
      return await this.#migrateRetiredThreadModel(page.thread, canCommit);
    } catch (error) {
      if (!canCommit()) throw new MutationAuthorityChangedError();
      if (!(error instanceof MutationAuthorityChangedError)) {
        recordFailure("thread.hydration.open", error);
        if (
          this.#isCurrentHydration(threadId, token)
          && this.context.store.getState().activeThreadId === threadId
        ) {
          this.#publishHydrationFailure(threadId, error);
        }
      }
      throw error;
    } finally {
      this.#finishHydration(threadId, token);
    }
  }

  async loadOlderThreadHistory(threadId: string): Promise<void> {
    const state = this.context.store.getState();
    const history = state.threadHistoryByThread[threadId];
    const cursor = history?.nextCursor;
    if (!cursor || history.loadingOlder || state.activeThreadId !== threadId) return;
    const requestEpoch = this.#readEpoch;
    const authority = this.context.mutations.captureAuthority();
    const owner = {};
    this.#olderHistoryOwners.set(threadId, owner);
    this.context.store.setState((current) => ({
      threadHistoryByThread: {
        ...current.threadHistoryByThread,
        [threadId]: { ...history, loadingOlder: true, failure: null },
      },
    }));
    try {
      const page = await this.context.client.readThreadHistory(threadId, cursor);
      if (
        requestEpoch !== this.#readEpoch
        || !this.context.mutations.authorityIsCurrent(authority)
        || this.context.store.getState().activeThreadId !== threadId
        || this.context.store.getState().threadHistoryByThread[threadId]?.nextCursor !== cursor
      ) return;
      this.context.store.setState((current) => {
        const existing = current.threads[threadId];
        if (!existing) return {};
        const existingIds = new Set(existing.turns.map((turn) => turn.id));
        return {
          threads: {
            ...current.threads,
            [threadId]: {
              ...page.thread,
              turns: [
                ...page.thread.turns.filter((turn) => !existingIds.has(turn.id)),
                ...existing.turns,
              ],
            },
          },
          threadHistoryByThread: {
            ...current.threadHistoryByThread,
            [threadId]: {
              nextCursor: page.nextCursor,
              activeTurnId: page.activeTurnId,
              loadingOlder: false,
              failure: null,
            },
          },
        };
      });
    } catch (error) {
      if (
        requestEpoch !== this.#readEpoch
        || !this.context.mutations.authorityIsCurrent(authority)
        || this.context.store.getState().activeThreadId !== threadId
      ) return;
      recordFailure("thread.history.load-older", error);
      let nextCursor: string | null = cursor;
      if (
        error instanceof LocalApiError
        && error.code === "thread_history_cursor_invalid"
      ) nextCursor = null;
      const failure = toCommandFailure(error, {
        code: "thread_history_load_failed",
        message: "Earlier conversation history could not be loaded.",
        action: "Retry loading earlier messages.",
      });
      this.context.store.setState((current) => ({
        threadHistoryByThread: {
          ...current.threadHistoryByThread,
          [threadId]: {
            ...(current.threadHistoryByThread[threadId] ?? history),
            nextCursor,
            loadingOlder: false,
            failure,
          },
        },
      }));
    } finally {
      if (this.#olderHistoryOwners.get(threadId) === owner) {
        this.#olderHistoryOwners.delete(threadId);
        this.context.store.setState((current) => {
          const latest = current.threadHistoryByThread[threadId];
          if (!latest?.loadingOlder) return {};
          return {
            threadHistoryByThread: {
              ...current.threadHistoryByThread,
              [threadId]: { ...latest, loadingOlder: false },
            },
          };
        });
      }
    }
  }

  refreshMissingTerminalTurn(
    threadId: string,
    turnId: string,
    projected: ThreadResource | undefined,
  ): void {
    const turn = projected?.turns.find((candidate) => candidate.id === turnId);
    if (turn && turn.state !== "inProgress") return;
    const key = `${threadId}\0${turnId}`;
    if (this.#terminalRefreshes.has(key)) return;
    const requestEpoch = this.#readEpoch;
    const authority = this.context.mutations.captureAuthority();
    const operation = this.context.client.readThreadHistory(threadId)
      .then((page) => {
        if (
          requestEpoch !== this.#readEpoch
          || !this.context.mutations.authorityIsCurrent(authority)
        ) return;
        this.#acceptFirstHistoryPage(page, false, false);
      })
      .catch((error: unknown) => {
        // error-policy: best-effort terminal reconciliation preserves the current event projection until the next authoritative refresh
        recordBestEffortFailureOrNullHandler("thread.terminal-refresh")(error);
      })
      .finally(() => {
        if (this.#terminalRefreshes.get(key) === operation) {
          this.#terminalRefreshes.delete(key);
        }
      });
    this.#terminalRefreshes.set(key, operation);
  }

  async resumeThread(
    threadId: string,
    options: { activate?: boolean; canCommit?: () => boolean } = {},
  ): Promise<ThreadResource> {
    const thread = await this.#mutation(
      `thread.resume:${threadId}`,
      "resume",
      (requestId) =>
        this.context.client.resumeThread(threadId, requestId),
      undefined,
      undefined,
      { canCommit: options.canCommit },
    );
    this.upsertThread(thread, options.activate ?? true);
    return thread;
  }

  async deleteThread(threadId: string): Promise<void> {
    this.invalidateArchivedHydration();
    await this.#mutation(
      `thread.delete:${threadId}`,
      "delete",
      (requestId) =>
        this.context.client.deleteThread(threadId, requestId),
    );
    this.invalidateHydration(threadId);
    this.context.store.setState((state) => {
      const next = removeActiveThread(state, threadId);
      const archivedThreads = { ...next.archivedThreads };
      delete archivedThreads[threadId];
      return {
        ...next,
        archivedThreads,
        archivedThreadOrder: next.archivedThreadOrder.filter(
          (id) => id !== threadId,
        ),
        // Positive proof of retirement for anything holding per-thread work.
        retiredThreadIds: withRetiredThread(next.retiredThreadIds, threadId),
      };
    }, true);
    this.#refreshArchivedListAfterMutation();
  }

  selectThread(threadId: string): void {
    const state = this.context.store.getState();
    const thread = state.threads[threadId];
    if (!thread) return;
    if (state.activeThreadId !== threadId) {
      this.invalidateOpenAuthority();
      this.context.mutations.clearVisiblePublishedFailure();
    }
    this.context.store.setState({
      activeProjectId: this.options.projectIdForThread(threadId),
      activeThreadId: threadId,
      selectedModelId: selectReadyModel(state, thread.model)?.modelId
        ?? state.selectedModelId,
    });
  }

  invalidateOpenAuthority(): void {
    this.#openEpoch = {};
    // History reads publish outside MutationCoordinator. Retire only our visible error when
    // navigation leaves its owner, without hiding account/service failures.
    const failure = this.context.store.getState().failure;
    if (failure && [...this.#publishedHydrationFailures.values()].includes(failure)) {
      this.context.store.setState({ failure: null });
    }
  }

  upsertThread(thread: ThreadResource, activate = true): void {
    this.context.store.setState((state) => {
      const activeThreadId = activate ? thread.id : state.activeThreadId;
      const reconciled = reconcileThreadResource(
        state.threads[thread.id],
        thread,
      );
      return {
        threads: { ...state.threads, [thread.id]: reconciled },
        threadOrder: state.threadOrder.includes(thread.id)
          ? state.threadOrder
          : [thread.id, ...state.threadOrder],
        activeThreadId,
        selectedModelId: activeThreadId === thread.id
          ? (
              selectReadyModel(state, reconciled.model)?.modelId
              ?? state.selectedModelId
            )
          : state.selectedModelId,
      };
    });
  }

  beginHydration(threadId: string): ThreadHydrationToken {
    this.#clearHydrationFailure(threadId);
    const token = { epoch: this.#hydrationEpoch };
    this.#hydrationTokens.set(threadId, token);
    return token;
  }

  scheduleHydration(
    threadId: string,
    token: ThreadHydrationToken,
  ): Promise<void> {
    const pending = this.#pendingHydrations.get(token);
    if (pending) return pending;
    const openEpoch = this.#openEpoch;
    const operation = this.context.client.readThreadHistory(threadId)
      .then(async (page) => {
        if (!this.#isCurrentHydration(threadId, token)) return;
        this.#acceptFirstHistoryPage(page, false);
        await this.#hydrateThreadDetails(page.thread, token);
        if (this.#isCurrentHydration(threadId, token)) {
          this.#clearHydrationFailure(threadId);
        }
      })
      .catch((error: unknown) => {
        recordFailure("thread.hydration.schedule", error);
        if (this.#isCurrentHydration(threadId, token) && openEpoch === this.#openEpoch) {
          this.#publishHydrationFailure(threadId, error);
        }
      })
      .finally(() => {
        this.#pendingHydrations.delete(token);
        this.#finishHydration(threadId, token);
      });
    this.#pendingHydrations.set(token, operation);
    return operation;
  }

  invalidateHydration(threadId: string): void {
    this.#hydrationTokens.delete(threadId);
    this.#olderHistoryOwners.delete(threadId);
    for (const key of this.#terminalRefreshes.keys()) {
      if (key.startsWith(`${threadId}\0`)) this.#terminalRefreshes.delete(key);
    }
    this.context.store.setState((state) => {
      const threadHistoryByThread = { ...state.threadHistoryByThread };
      delete threadHistoryByThread[threadId];
      return { threadHistoryByThread };
    });
  }

  invalidateAllHydrations(): void {
    this.#readEpoch = {};
    this.#hydrationEpoch = {};
    this.#hydrationTokens.clear();
    this.#olderHistoryOwners.clear();
    this.#terminalRefreshes.clear();
    this.#archivedListLoaded = false;
    const current = this.context.store.getState().failure;
    if ([...this.#publishedHydrationFailures.values()].includes(current!)) {
      this.context.store.setState({ failure: null });
    }
    this.#publishedHydrationFailures.clear();
    this.context.store.setState({ threadHistoryByThread: {} });
  }

  invalidateArchivedHydration(): void {
    this.#archivedHydrationToken = null;
  }

  // An archived-membership mutation commits after any overlapping list fetch started, so a
  // previously loaded archived list can hold pre-mutation data. Re-hydrate it in the background;
  // the dirty flag coalesces mutation bursts (e.g. project archive loops) into a trailing refresh.
  #refreshArchivedListAfterMutation(): void {
    this.invalidateArchivedHydration();
    if (!this.#archivedListLoaded) return;
    this.#archivedListDirty = true;
    if (this.#archivedListRefresh) return;
    this.#archivedListRefresh = (async () => {
      while (this.#archivedListDirty) {
        this.#archivedListDirty = false;
        await this.hydrateArchivedThreads();
      }
    })().finally(() => {
      this.#archivedListRefresh = null;
    });
  }

  async #migrateRetiredThreadModel(
    thread: ThreadResource,
    canCommit: () => boolean = () => true,
  ): Promise<ThreadResource> {
    if (!canCommit()) throw new MutationAuthorityChangedError();
    const state = this.context.store.getState();
    const model = thread.model;
    if (!model || selectReadyModel(state, model)) return thread;
    if (isReservedModel(state, model)) return thread;
    if (state.catalogStatus !== "ready" || !state.providerCatalog) return thread;
    const targetModel = reconcileSelectedModel(state.providerCatalog, null);
    if (!targetModel) return thread;
    try {
      return await this.updateThreadModel(
        thread.id,
        targetModel,
        "high",
        { canCommit },
      );
    } catch (error) {
      if (!canCommit() || error instanceof MutationAuthorityChangedError) {
        throw new MutationAuthorityChangedError();
      }
      // error-policy: best-effort retired-model migration preserves the still-usable original thread
      recordBestEffortFailure("thread.model.retired-migration", error);
      return thread;
    }
  }

  async #hydrateThreadDetails(
    thread: ThreadResource,
    token: ThreadHydrationToken,
  ): Promise<void> {
    const [metadata, placementRead] = await Promise.all([
      // error-policy: best-effort thread details remain usable without optional display metadata
      this.context.client.listThreadMetadata([thread.id])
        .catch(recordBestEffortFailureOrNullHandler("local-api.listThreadMetadata")),
      this.context.client.readPlacement(thread.id).then(
        (placement) => ({ placement, error: null }),
        (error: unknown) => ({ placement: null, error }),
      ),
    ]);
    if (!this.#isCurrentHydration(thread.id, token)) return;
    const placement = placementRead.placement as PlacementResource | null;
    if (!placement) this.options.acceptPlacementReadFailure?.(thread.id, placementRead.error);
    const displayMetadata = metadata?.data.find(
      (item) => item.threadId === thread.id,
    );
    this.context.store.setState((state) => {
      const archivedThreads = { ...state.archivedThreads };
      delete archivedThreads[thread.id];
      const current = state.threads[thread.id];
      const hydrated = reconcileThreadResource(
        current,
        current ? { ...thread, turns: current.turns } : thread,
      );
      return {
        threads: {
          ...state.threads,
          [thread.id]: hydrated,
        },
        threadOrder: state.threadOrder.includes(thread.id)
          ? state.threadOrder
          : [thread.id, ...state.threadOrder],
        ...(displayMetadata
          ? {
              threadMetadata: {
                ...state.threadMetadata,
                [thread.id]: displayMetadata,
              },
            }
          : {}),
        ...(placement
          ? { placements: { ...state.placements, [thread.id]: placement } }
          : {}),
        archivedThreads,
        archivedThreadOrder: state.archivedThreadOrder.filter(
          (id) => id !== thread.id,
        ),
      };
    });
    if (placement) this.options.acceptPlacementReadSuccess?.(thread.id);
    this.options.onThreadMetadataChanged?.();
  }

  #isCurrentHydration(
    threadId: string,
    token: ThreadHydrationToken,
  ): boolean {
    return token.epoch === this.#hydrationEpoch
      && this.#hydrationTokens.get(threadId) === token;
  }

  async #readThreadHistoryPage(
    threadId: string,
    canCommit: () => boolean = () => true,
  ): Promise<ThreadHistoryPageResource> {
    const readEpoch = this.#readEpoch;
    const authority = this.context.mutations.captureAuthority();
    const page = await this.context.client.readThreadHistory(threadId);
    if (
      readEpoch !== this.#readEpoch
      || !this.context.mutations.authorityIsCurrent(authority)
      || !canCommit()
    ) throw new MutationAuthorityChangedError();
    return page;
  }

  #acceptFirstHistoryPage(
    page: ThreadHistoryPageResource,
    activate = true,
    preserveInProgress = true,
  ): void {
    this.context.store.setState((state) => {
      const currentThread = state.threads[page.thread.id];
      const acceptedThread = currentThread
        ? reconcileThreadResource(currentThread, {
            ...page.thread,
            turns: page.thread.turns.map((turn) => {
              const current = currentThread.turns.find((candidate) => candidate.id === turn.id);
              return preserveInProgress && current?.state === "inProgress" ? current : turn;
            }),
          })
        : page.thread;
      return {
      threads: { ...state.threads, [page.thread.id]: acceptedThread },
      threadOrder: state.threadOrder.includes(page.thread.id)
        ? state.threadOrder
        : [page.thread.id, ...state.threadOrder],
      activeThreadId: activate ? page.thread.id : state.activeThreadId,
      selectedModelId: activate
        ? selectReadyModel(state, page.thread.model)?.modelId ?? state.selectedModelId
        : state.selectedModelId,
      threadHistoryByThread: {
        ...state.threadHistoryByThread,
        [page.thread.id]: {
          nextCursor: page.nextCursor,
          activeTurnId: page.activeTurnId,
          loadingOlder: false,
          failure: null,
        },
      },
      };
    });
    this.options.onThreadMetadataChanged?.();
  }

  #finishHydration(threadId: string, token: ThreadHydrationToken): void {
    if (this.#hydrationTokens.get(threadId) === token) {
      this.#hydrationTokens.delete(threadId);
    }
  }

  #mutation<T>(
    scope: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    intent = scope,
    family = scope,
    options: { canCommit?: () => boolean } = {},
  ): Promise<T> {
    return this.context.mutations.intentMutation({
      canCommit: options.canCommit,
      family,
      intent,
      prefix,
      operation,
    });
  }

  #publishHydrationFailure(threadId: string, error: unknown): void {
    // Background hydration may finish after the user has selected a different conversation.
    // It must not replace that conversation's notice (or an unrelated service failure).
    if (this.context.store.getState().activeThreadId !== threadId) return;
    const failure = toCommandFailure(error, {
      code: "thread_hydration_failed",
      message: "The conversation details could not be loaded.",
      action: "Refresh the conversation and retry.",
    });
    this.#publishedHydrationFailures.set(threadId, failure);
    this.context.store.setState({ failure });
  }

  #clearHydrationFailure(threadId: string): void {
    const failure = this.#publishedHydrationFailures.get(threadId);
    if (failure && this.context.store.getState().failure === failure) {
      this.context.store.setState({ failure: null });
    }
    this.#publishedHydrationFailures.delete(threadId);
  }
}

function modelUnavailable(): LocalApiError {
  return new LocalApiError(409, {
    code: "model_unavailable",
    message: "The selected Cata model is unavailable.",
    action: "Choose a verified model in Provider settings and retry.",
  });
}
