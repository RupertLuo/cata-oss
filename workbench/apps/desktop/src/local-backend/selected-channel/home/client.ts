import { decodeFinancingPage, type FinancingPage, type FinancingQuery } from "./financing";
import { decodeMarketSearch, type MarketSymbol, decodeMarketSeries, decodeMarketWatchlist, type MarketSeries, type MarketWatchlist } from "./market";
import { decodeFeedSync, type FeedSyncResource, type FeedSyncAction } from "./feed";
import { decodeFeedReading, type FeedReadingResource } from "./feed";
import { decodeFeedPreferences, decodeFeedArchive, type FeedPreferences, type FeedArchiveResource } from "./feed";
import { decodeFeedSearch, type FeedSearchResource, decodeHomeFeed, type HomeFeedResource, type FeedFeedbackKind } from "./feed";
import type { TurnStartRequest, TurnStartResource } from "../../contracts";
import {
  decodeHomeConversationEntry,
  decodeHomeConversationList,
  decodeHomeConversationStart,
  decodeHomeTurnStart,
  type HomeConversationEntryResource,
  type HomeConversationListResource,
  type HomeConversationStartRequest,
  type HomeConversationStartResource,
} from "./contracts";

interface HomeTransport {
  request<T>(
    path: string,
    decode: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "DELETE",
    requestId: string,
    body?: unknown,
    decode?: (value: unknown) => T,
  ): Promise<T>;
  segment(value: string): string;
  contractError(): Error;
}

export interface HomeClient {
  financing?(query: FinancingQuery, signal?: AbortSignal): Promise<FinancingPage>;
  marketSearch?(query: string, signal?: AbortSignal): Promise<MarketSymbol[]>;
  marketWatchlist?(update?: MarketWatchlist, requestId?: string): Promise<MarketWatchlist>;
  marketSeries?(code: string, interval: "day" | "minute", signal?: AbortSignal): Promise<MarketSeries>;
  feedSync?(action: FeedSyncAction, revision: number | null, requestId: string): Promise<FeedSyncResource>;

  feedReading?(eventId: string, sourceId: string, refresh: boolean, requestId: string): Promise<FeedReadingResource>;

  feedPreferences?(update?: FeedPreferences, requestId?: string): Promise<FeedPreferences>;
  feedArchive?(cursor: string | null, requestId: string): Promise<FeedArchiveResource>;

  searchFeed?(query: string, requestId: string): Promise<FeedSearchResource>;
  prioritizeFeedMedia?(eventIds: string[], requestId: string): Promise<void>;
  readFeed?(signal?: AbortSignal): Promise<HomeFeedResource>;
  refreshFeed?(requestId: string): Promise<HomeFeedResource>;
  feedbackFeed?(eventId: string, kind: FeedFeedbackKind, requestId: string): Promise<HomeFeedResource>;
  list(signal?: AbortSignal): Promise<HomeConversationListResource>;
  start(
    request: HomeConversationStartRequest,
    requestId: string,
  ): Promise<HomeConversationStartResource>;
  select(
    threadId: string | null,
    requestId: string,
  ): Promise<HomeConversationListResource>;
  startTurn(
    threadId: string,
    request: TurnStartRequest,
    requestId: string,
  ): Promise<TurnStartResource>;
  rerun(
    threadId: string,
    itemId: string,
    prompt: string | undefined,
    requestId: string,
  ): Promise<HomeConversationStartResource>;
  startSideConversation(
    parentThreadId: string,
    request: HomeConversationStartRequest,
    requestId: string,
  ): Promise<HomeConversationStartResource>;
  startSideTurn(
    threadId: string,
    request: TurnStartRequest,
    requestId: string,
  ): Promise<TurnStartResource>;
  steerTurn(
    threadId: string,
    turnId: string,
    request: { prompt: string },
    requestId: string,
  ): Promise<void>;
  rename(
    threadId: string,
    name: string,
    requestId: string,
  ): Promise<HomeConversationEntryResource>;
  delete(threadId: string, requestId: string): Promise<void>;
}

const BASE = "/v1/selected-channel/home";

export function createHomeClient(transport: HomeTransport): HomeClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch {
      throw transport.contractError();
    }
  };
  return {
    financing: (query, signal) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
      return transport.request(`/v1/financing?${params}`, decode(decodeFinancingPage), signal);
    },
    marketSearch: (query, signal) => transport.request(`/v1/market/search?q=${encodeURIComponent(query)}`, decode(decodeMarketSearch), signal),
    marketWatchlist: (update, requestId) => update ? transport.mutation("/v1/market/watchlist", "POST", requestId!, update, decode(decodeMarketWatchlist)) : transport.request("/v1/market/watchlist", decode(decodeMarketWatchlist)),
    marketSeries: (code, interval, signal) => transport.request(`/v1/market/series?code=${encodeURIComponent(code)}&interval=${interval}`, decode(decodeMarketSeries), signal),
    feedSync: (action, revision, requestId) => transport.mutation("/v1/home-feed/sync", "POST", requestId, {action,revision}, decode(decodeFeedSync)),
    feedReading: (eventId, sourceId, refresh, requestId) => transport.mutation("/v1/home-feed/reading", "POST", requestId, {eventId,sourceId,refresh}, decode(decodeFeedReading)),
    feedPreferences: (update, requestId) => update ? transport.mutation("/v1/home-feed/preferences", "POST", requestId!, update, decode(decodeFeedPreferences)) : transport.request("/v1/home-feed/preferences", decode(decodeFeedPreferences)),
    feedArchive: (cursor, requestId) => transport.mutation("/v1/home-feed/archive", "POST", requestId, {cursor}, decode(decodeFeedArchive)),
    searchFeed: (query, requestId) => transport.mutation("/v1/home-feed/search", "POST", requestId, {query}, decode(decodeFeedSearch)),
    prioritizeFeedMedia: async (eventIds, requestId) => { await transport.mutation("/v1/home-feed/media-priority", "POST", requestId, { eventIds }); },
    readFeed: signal => transport.request("/v1/home-feed", decode(decodeHomeFeed), signal),
    refreshFeed: requestId => transport.mutation("/v1/home-feed/refresh", "POST", requestId, {}, decode(decodeHomeFeed)),
    feedbackFeed: (eventId, kind, requestId) => transport.mutation("/v1/home-feed/feedback", "POST", requestId, { eventId, kind }, decode(decodeHomeFeed)),
    list: (signal) => transport.request(
      `${BASE}/conversations`,
      decode(decodeHomeConversationList),
      signal,
    ),
    start: (request, requestId) => transport.mutation(
      `${BASE}/conversations`,
      "POST",
      requestId,
      request,
      decode(decodeHomeConversationStart),
    ),
    select: (threadId, requestId) => transport.mutation(
      `${BASE}/selection`,
      "POST",
      requestId,
      { threadId },
      decode(decodeHomeConversationList),
    ),
    startTurn: (threadId, request, requestId) => transport.mutation(
      `${BASE}/conversations/${transport.segment(threadId)}/turns`,
      "POST",
      requestId,
      request,
      decode(decodeHomeTurnStart),
    ),
    rerun: (threadId, itemId, prompt, requestId) => transport.mutation(
      `${BASE}/conversations/${transport.segment(threadId)}/reruns`,
      "POST",
      requestId,
      { itemId, ...(prompt === undefined ? {} : { prompt }) },
      decode(decodeHomeConversationStart),
    ),
    startSideConversation: (parentThreadId, request, requestId) => transport.mutation(
      `${BASE}/conversations/${transport.segment(parentThreadId)}/side-conversations`,
      "POST",
      requestId,
      request,
      decode(decodeHomeConversationStart),
    ),
    startSideTurn: (threadId, request, requestId) => transport.mutation(
      `${BASE}/side-conversations/${transport.segment(threadId)}/turns`,
      "POST",
      requestId,
      request,
      decode(decodeHomeTurnStart),
    ),
    steerTurn: async (threadId, turnId, request, requestId) => {
      await transport.mutation(
        `${BASE}/conversations/${transport.segment(threadId)}/turns/`
          + `${transport.segment(turnId)}/steer`,
        "POST",
        requestId,
        request,
      );
    },
    rename: (threadId, name, requestId) => transport.mutation(
      `${BASE}/conversations/${transport.segment(threadId)}/name`,
      "POST",
      requestId,
      { name },
      decode(decodeHomeConversationEntry),
    ),
    delete: async (threadId, requestId) => {
      await transport.mutation(
        `${BASE}/conversations/${transport.segment(threadId)}`,
        "DELETE",
        requestId,
      );
    },
  };
}
