import type { FinancingQuery } from "../../../local-backend/selected-channel/home/financing";
import type { MarketWatchlist } from "../../../local-backend/selected-channel/home/market";
import type { FeedSyncAction, FeedSyncResource, FeedReadingResource, FeedPreferences, FeedArchiveResource, FeedSearchResource, FeedFeedbackKind, HomeFeedResource } from "../../../local-backend/selected-channel/home/feed";
import type {
  ThreadResource,
  TurnStartRequest,
  TurnStartResource,
} from "../../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  HomeClient,
  HomeConversationListResource,
  HomeConversationStartRequest,
  HomeConversationStartResource,
} from "../../../local-backend/selected-channel/home";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { reconcileThreadResource } from "../../thread-reconcile";
import type { WorkbenchState, WorkbenchStore } from "../../workbench-store";
import {
  initialHomeChannelState,
  type HomeChannelMutation,
  type HomeChannelState,
} from "./state";

type RequestIdFactory = (prefix: string) => string;

interface ControllerEpoch {
  generation: number;
  accountEpoch: number;
  accountId: string;
  serviceInstanceId: string;
}

export interface HomeChannelActions {
  load(): Promise<void>;
  newDraft(): void;
  select(threadId: string): Promise<void>;
  start(request: HomeConversationStartRequest): Promise<HomeConversationStartResource>;
  startTurn(threadId: string, request: TurnStartRequest): Promise<TurnStartResource>;
  rerun(
    threadId: string,
    itemId: string,
    prompt?: string,
  ): Promise<HomeConversationStartResource>;
  startSideConversation(
    parentThreadId: string,
    request: HomeConversationStartRequest,
  ): Promise<HomeConversationStartResource>;
  startSideTurn(threadId: string, request: TurnStartRequest): Promise<TurnStartResource>;
  guideTurn(threadId: string, turnId: string, request: TurnStartRequest): Promise<void>;
  rename(threadId: string, name: string): Promise<void>;
  delete(threadId: string): Promise<void>;
}

export class HomeChannelController implements HomeChannelActions {
  readonly #client: HomeClient;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  #generation = 0;
  #loadAbort: AbortController | null = null;
  readonly #mutationOwners = new Map<HomeChannelMutation, object>();

  constructor(
    client: HomeClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory,
  ) {
    this.#client = client;
    this.#store = store;
    this.#requestId = requestId;
  }

  async financing(query: FinancingQuery, signal?: AbortSignal) {
    const epoch = this.#epoch();
    if (!this.#client.financing) throw new Error("融资数据服务暂不可用，请更新客户端。");
    const result = await this.#client.financing(query, signal);
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async marketSearch(query: string, signal?: AbortSignal) {
    const epoch = this.#epoch();
    if (!this.#client.marketSearch) throw new Error("market_unavailable");
    const result = await this.#client.marketSearch(query, signal);
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async marketWatchlist(update?: MarketWatchlist) {
    const epoch = this.#epoch();
    if (!this.#client.marketWatchlist) throw new Error("market_unavailable");
    const result = await this.#client.marketWatchlist(update, this.#requestId("market-watchlist"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async marketSeries(code: string, interval: "day" | "minute", signal?: AbortSignal) {
    const epoch = this.#epoch();
    if (!this.#client.marketSeries) throw new Error("market_unavailable");
    const result = await this.#client.marketSeries(code, interval, signal);
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async feedSync(action: FeedSyncAction, revision: number | null): Promise<FeedSyncResource> {
    const epoch=this.#epoch();
    if(!this.#client.feedSync)throw new Error("home_feed_unavailable");
    const result=await this.#client.feedSync(action,revision,this.#requestId("feed-sync"));
    if(!this.#epochIsCurrent(epoch))throw accountRequired();
    return result;
  }
  async feedReading(eventId: string, sourceId: string, refresh: boolean): Promise<FeedReadingResource> {
    const epoch=this.#epoch();
    if(!this.#client.feedReading)throw new Error("home_feed_unavailable");
    const result=await this.#client.feedReading(eventId,sourceId,refresh,this.#requestId("feed-reading"));
    if(!this.#epochIsCurrent(epoch))throw accountRequired();
    return result;
  }
  async feedPreferences(update?: FeedPreferences): Promise<FeedPreferences> {
    const epoch=this.#epoch();
    if (!this.#client.feedPreferences) throw new Error("home_feed_unavailable");
    const result=await this.#client.feedPreferences(update,this.#requestId("feed-preferences"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async feedArchive(cursor: string | null): Promise<FeedArchiveResource> {
    const epoch=this.#epoch();
    if (!this.#client.feedArchive) throw new Error("home_feed_unavailable");
    const result=await this.#client.feedArchive(cursor,this.#requestId("feed-archive"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async searchFeed(query: string): Promise<FeedSearchResource> {
    const epoch = this.#epoch();
    if (!this.#client.searchFeed) throw new Error("home_feed_unavailable");
    const result = await this.#client.searchFeed(query, this.#requestId("feed-search"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async prioritizeFeedMedia(eventIds: string[]): Promise<void> {
    const epoch = this.#epoch();
    if (!this.#client.prioritizeFeedMedia) return;
    await this.#client.prioritizeFeedMedia(eventIds, this.#requestId("feed-media"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
  }
  async readFeed(signal?: AbortSignal): Promise<HomeFeedResource> {
    const epoch = this.#epoch();
    if (!this.#client.readFeed) throw new Error("home_feed_unavailable");
    const result = await this.#client.readFeed(signal);
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async refreshFeed(): Promise<HomeFeedResource> {
    const epoch = this.#epoch();
    if (!this.#client.refreshFeed) throw new Error("home_feed_unavailable");
    const result = await this.#client.refreshFeed(this.#requestId("feed-refresh"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }
  async feedbackFeed(eventId: string, kind: FeedFeedbackKind): Promise<HomeFeedResource> {
    const epoch = this.#epoch();
    if (!this.#client.feedbackFeed) throw new Error("home_feed_unavailable");
    const result = await this.#client.feedbackFeed(eventId, kind, this.#requestId("feed-feedback"));
    if (!this.#epochIsCurrent(epoch)) throw accountRequired();
    return result;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#loadAbort?.abort();
    this.#loadAbort = null;
    this.#mutationOwners.clear();
    // The load we just orphaned owns the "loading" status, and both of its
    // continuations are now no-ops: the abort silences the catch and the bumped
    // generation silences the success path. Hand the status back, or nothing
    // ever clears it -- the Home composer stays disabled while it reads
    // "loading", with no in-app way out once that strands a first load.
    if (this.#store.getState().selectedChannel.home.status === "loading") {
      this.#patch({ status: "idle" });
    }
    const mutations = this.#store.getState().selectedChannel.home.mutations;
    if (Object.values(mutations).some(Boolean)) {
      this.#patch({
        mutations: Object.fromEntries(
          Object.keys(mutations).map((kind) => [kind, false]),
        ) as HomeChannelState["mutations"],
      });
    }
  }

  reset(): void {
    this.invalidate();
    this.#store.setState((state) => ({
      threads: Object.fromEntries(
        Object.entries(state.threads).filter(([, thread]) => !isHomeThread(thread)),
      ),
      selectedChannel: {
        ...state.selectedChannel,
        home: initialHomeChannelState(),
      },
    }));
  }

  async load(): Promise<void> {
    const current = this.#store.getState();
    if (!activeIdentity(current)) {
      this.reset();
      return;
    }
    this.#loadAbort?.abort();
    const abort = new AbortController();
    this.#loadAbort = abort;
    const epoch = this.#newLoadEpoch(current);
    this.#patch({ status: "loading" });
    try {
      const resource = await this.#client.list(abort.signal);
      if (this.#epochIsCurrent(epoch) && this.#loadAbort === abort) {
        this.#applyList(resource, true);
      }
    } catch (error) {
      if (!abort.signal.aborted && this.#epochIsCurrent(epoch)) {
        this.#patch({
          status: "error",
          readFailure: homeFailure(
            error,
            "selected_channel_home_history_failed",
            "Home conversation history could not be loaded.",
            "Retry loading Home conversation history.",
          ),
        });
        throw error;
      }
    } finally {
      if (this.#loadAbort === abort) {
        this.#loadAbort = null;
        // Neither branch above claimed the status: this load lost its epoch to
        // an identity change, or failed after being aborted. A newer load would
        // have replaced #loadAbort and owns "loading" itself, so it is ours to
        // release -- the success and failure paths have already moved it on.
        if (this.#store.getState().selectedChannel.home.status === "loading") {
          this.#patch({ status: "idle" });
        }
      }
    }
  }

  newDraft(): void {
    this.#patch({
      selectedThreadId: null,
      draft: true,
    });
  }

  async select(threadId: string): Promise<void> {
    await this.#mutation("selecting", async () => (
      this.#client.select(threadId, this.#requestId("home-select"))
    ), (resource) => this.#applyList(resource));
  }

  start(
    request: HomeConversationStartRequest,
  ): Promise<HomeConversationStartResource> {
    return this.#mutation("starting", () => (
      this.#client.start(request, this.#requestId("home-start"))
    ), (resource) => this.#applyStarted(resource, true));
  }

  startTurn(
    threadId: string,
    request: TurnStartRequest,
  ): Promise<TurnStartResource> {
    return this.#mutation("starting", () => (
      this.#client.startTurn(threadId, request, this.#requestId("home-turn"))
    ));
  }

  rerun(
    threadId: string,
    itemId: string,
    prompt?: string,
  ): Promise<HomeConversationStartResource> {
    return this.#mutation("rerunning", () => (
      this.#client.rerun(
        threadId,
        itemId,
        prompt,
        this.#requestId("home-rerun"),
      )
    ), (resource) => this.#applyStarted(resource, true));
  }

  startSideConversation(
    parentThreadId: string,
    request: HomeConversationStartRequest,
  ): Promise<HomeConversationStartResource> {
    return this.#mutation("starting", () => (
      this.#client.startSideConversation(
        parentThreadId,
        request,
        this.#requestId("home-side-start"),
      )
    ), (resource) => this.#upsertThread(resource.conversation.thread));
  }

  startSideTurn(
    threadId: string,
    request: TurnStartRequest,
  ): Promise<TurnStartResource> {
    return this.#mutation("starting", () => (
      this.#client.startSideTurn(
        threadId,
        request,
        this.#requestId("home-side-turn"),
      )
    ));
  }

  async guideTurn(
    threadId: string,
    turnId: string,
    request: TurnStartRequest,
  ): Promise<void> {
    const kind = "starting" as const;
    const epoch = this.#epoch();
    const owner = {};
    this.#mutationOwners.set(kind, owner);
    this.#patch({
      mutations: {
        ...this.#store.getState().selectedChannel.home.mutations,
        [kind]: true,
      },
    });
    try {
      await this.#client.steerTurn(
        threadId,
        turnId,
        { prompt: request.prompt },
        this.#requestId("home-steer"),
      );
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        this.#patchMutationFailure(kind, null);
      }
    } catch (error) {
      if (
        error instanceof LocalApiError
        && error.code === "turn_no_active"
        && this.#mutationIsCurrent(kind, owner, epoch)
      ) {
        await this.startTurn(threadId, request);
        return;
      }
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        this.#patchMutationFailure(kind, homeFailure(
          error,
          "selected_channel_home_turn_failed",
          "The Home conversation turn could not be updated.",
          "Retry this Home conversation operation.",
        ));
      }
      throw error;
    } finally {
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        this.#mutationOwners.delete(kind);
        this.#patch({
          mutations: {
            ...this.#store.getState().selectedChannel.home.mutations,
            [kind]: false,
          },
        });
      }
    }
  }

  async rename(threadId: string, name: string): Promise<void> {
    await this.#mutation("renaming", () => (
      this.#client.rename(threadId, name, this.#requestId("home-rename"))
    ), (entry) => this.#upsertThread(entry.thread));
  }

  async delete(threadId: string): Promise<void> {
    await this.#mutation("deleting", () => (
      this.#client.delete(threadId, this.#requestId("home-delete"))
    ), () => this.#removeThread(threadId));
  }

  async #mutation<T>(
    kind: HomeChannelMutation,
    execute: () => Promise<T>,
    commit: (value: T) => void = () => undefined,
  ): Promise<T> {
    const epoch = this.#epoch();
    const owner = {};
    this.#mutationOwners.set(kind, owner);
    this.#patch({
      mutations: {
        ...this.#store.getState().selectedChannel.home.mutations,
        [kind]: true,
      },
    });
    try {
      const value = await execute();
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        commit(value);
        this.#patchMutationFailure(kind, null);
      }
      return value;
    } catch (error) {
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        this.#patchMutationFailure(kind, homeFailure(
          error,
          `selected_channel_home_${kind}_failed`,
          "The Home conversation operation could not be completed.",
          "Retry this Home conversation operation.",
        ));
      }
      throw error;
    } finally {
      if (this.#mutationIsCurrent(kind, owner, epoch)) {
        this.#mutationOwners.delete(kind);
        this.#patch({
          mutations: {
            ...this.#store.getState().selectedChannel.home.mutations,
            [kind]: false,
          },
        });
      }
    }
  }

  #applyList(resource: HomeConversationListResource, clearReadFailure = false): void {
    this.#store.setState((state) => ({
      threads: reconcileThreads(
        state.threads,
        resource.data.map((entry) => entry.thread),
      ),
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: resource.data.map((entry) => entry.thread.id),
          selectedThreadId: resource.selectedThreadId,
          draft: resource.selectedThreadId === null,
          status: "ready",
          ...(clearReadFailure ? { readFailure: null } : {}),
        },
      },
    }));
  }

  #applyStarted(resource: HomeConversationStartResource, addToHistory: boolean): void {
    const thread = resource.conversation.thread;
    this.#store.setState((state) => ({
      threads: reconcileThreads(state.threads, [thread]),
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          conversationIds: addToHistory
            ? [thread.id, ...state.selectedChannel.home.conversationIds.filter(
              (id) => id !== thread.id,
            )]
            : state.selectedChannel.home.conversationIds,
          selectedThreadId: addToHistory
            ? thread.id
            : state.selectedChannel.home.selectedThreadId,
          draft: addToHistory ? false : state.selectedChannel.home.draft,
          status: "ready",
        },
      },
    }));
  }

  #upsertThread(thread: ThreadResource): void {
    this.#store.setState((state) => ({
      threads: reconcileThreads(state.threads, [thread]),
    }));
  }

  #removeThread(threadId: string): void {
    this.#store.setState((state) => {
      const threads = { ...state.threads };
      delete threads[threadId];
      const wasSelected = state.selectedChannel.home.selectedThreadId === threadId;
      return {
        threads,
        selectedChannel: {
          ...state.selectedChannel,
          home: {
            ...state.selectedChannel.home,
            conversationIds: state.selectedChannel.home.conversationIds.filter(
              (id) => id !== threadId,
            ),
            selectedThreadId: wasSelected
              ? null
              : state.selectedChannel.home.selectedThreadId,
            draft: wasSelected || state.selectedChannel.home.draft,
          },
        },
      };
    });
  }

  #patch(patch: Partial<HomeChannelState>): void {
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        home: { ...state.selectedChannel.home, ...patch },
      },
    }));
  }

  #patchMutationFailure(kind: HomeChannelMutation, failure: AppFailure | null): void {
    this.#patch({
      mutationFailures: {
        ...this.#store.getState().selectedChannel.home.mutationFailures,
        [kind]: failure,
      },
    });
  }

  #newLoadEpoch(state: WorkbenchState): ControllerEpoch {
    this.#generation += 1;
    return epochFromState(state, this.#generation);
  }

  #epoch(): ControllerEpoch {
    const state = this.#store.getState();
    if (!activeIdentity(state)) throw accountRequired();
    return epochFromState(state, this.#generation);
  }

  #epochIsCurrent(epoch: ControllerEpoch): boolean {
    const state = this.#store.getState();
    return epoch.generation === this.#generation
      && state.account.access === "active"
      && (state.account.accountEpoch ?? 0) === epoch.accountEpoch
      && state.account.user?.id === epoch.accountId
      && state.serviceInstanceId === epoch.serviceInstanceId;
  }

  #mutationIsCurrent(
    kind: HomeChannelMutation,
    owner: object,
    epoch: ControllerEpoch,
  ): boolean {
    return this.#mutationOwners.get(kind) === owner && this.#epochIsCurrent(epoch);
  }
}

function reconcileThreads(
  current: Record<string, ThreadResource>,
  incoming: ThreadResource[],
): Record<string, ThreadResource> {
  if (incoming.length === 0) return current;
  const next = { ...current };
  for (const thread of incoming) {
    next[thread.id] = reconcileThreadResource(current[thread.id], thread);
  }
  return next;
}

function activeIdentity(state: WorkbenchState): boolean {
  return state.account.access === "active"
    && typeof state.account.user?.id === "string"
    && state.account.user.id.length > 0
    && typeof state.serviceInstanceId === "string"
    && state.serviceInstanceId.length > 0;
}

function epochFromState(state: WorkbenchState, generation: number): ControllerEpoch {
  return {
    generation,
    accountEpoch: state.account.accountEpoch ?? 0,
    accountId: state.account.user?.id ?? "",
    serviceInstanceId: state.serviceInstanceId ?? "",
  };
}

function isHomeThread(thread: ThreadResource): boolean {
  return thread.threadSource === "catalyst:selected-channel:home";
}

function accountRequired(): LocalApiError {
  return new LocalApiError(401, {
    code: "account_required",
    message: "Cata sign-in is required.",
    action: "Sign in and retry.",
  });
}

function homeFailure(
  error: unknown,
  code: string,
  message: string,
  action: string,
): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
  return failure.code === "selected_channel_home_unavailable"
    ? {
        ...failure,
        message: "精选频道首页暂时不可用。",
        action: "请重启 Cata 后重试。",
      }
    : failure;
}
