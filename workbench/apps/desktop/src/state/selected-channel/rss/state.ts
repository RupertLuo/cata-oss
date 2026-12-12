import type { EventEnvelope } from "../../../local-backend/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import {
  decodeRssSyncStatus,
  type RssArticleResource,
  type RssCatalogResource,
  type RssSourceGroupResource,
  type RssSyncStatusResource,
} from "../../../local-backend/selected-channel/rss/contracts";

export interface RssChannelState {
  catalog: RssCatalogResource | null;
  articles: RssArticleResource[];
  nextOffset: number | null;
  articlesCapped: boolean;
  sourceGroup: RssSourceGroupResource | null;
  category: string | null;
  catalogStatus: "idle" | "loading" | "ready" | "error";
  articlesStatus: "idle" | "loading" | "ready" | "error";
  syncStatus: RssSyncStatusResource;
  catalogFailure: AppFailure | null;
  articlesFailure: AppFailure | null;
  syncStatusFailure: AppFailure | null;
}

export interface RssChannelActions {
  setSourceGroup(sourceGroup: RssSourceGroupResource | null): Promise<unknown> | unknown;
  setCategory(category: string | null): Promise<unknown> | unknown;
  loadMore(): Promise<unknown> | unknown;
}

export function initialRssChannelState(): RssChannelState {
  return {
    catalog: null,
    articles: [],
    nextOffset: null,
    articlesCapped: false,
    sourceGroup: null,
    category: null,
    catalogStatus: "idle",
    articlesStatus: "idle",
    syncStatus: {
      status: "idle",
      completed: 0,
      total: 0,
      succeeded: 0,
      failed: 0,
      articleDiscovered: 0,
      lastSuccessAtMs: null,
      errorCode: null,
    },
    catalogFailure: null,
    articlesFailure: null,
    syncStatusFailure: null,
  };
}

export function reduceRssChannelEvent(
  state: RssChannelState,
  event: EventEnvelope,
): RssChannelState | null {
  if (
    event.kind !== "selectedChannel.rss.syncProgress"
    && event.kind !== "selectedChannel.rss.updated"
  ) return null;
  return { ...state, syncStatus: decodeRssSyncStatus(event.payload) };
}
