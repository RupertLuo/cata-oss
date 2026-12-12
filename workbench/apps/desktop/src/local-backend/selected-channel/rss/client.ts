import {
  RSS_SOURCE_GROUPS,
  decodeRssArticlePage,
  decodeRssCatalog,
  decodeRssSyncStatus,
  type RssArticlePageResource,
  type RssArticleQuery,
  type RssCatalogResource,
  type RssSyncStatusResource,
} from "./contracts";

export type {
  RssArticlePageResource,
  RssArticleQuery,
  RssArticleResource,
  RssCatalogResource,
  RssCategoryResource,
  RssSourceResource,
  RssSourceGroupResource,
  RssSyncStatusKindResource,
  RssSyncStatusResource,
} from "./contracts";

export interface RssClient {
  readRssCatalog(signal?: AbortSignal): Promise<RssCatalogResource>;
  listRssArticles(
    query?: RssArticleQuery,
    signal?: AbortSignal,
  ): Promise<RssArticlePageResource>;
  readRssSyncStatus(signal?: AbortSignal): Promise<RssSyncStatusResource>;
}

interface RssTransport {
  request<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T>;
  contractError(): Error;
}

const BASE = "/v1/selected-channel/rss";

export function createRssClient(transport: RssTransport): RssClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch {
      throw transport.contractError();
    }
  };
  return {
    readRssCatalog: (signal) => transport.request(
      `${BASE}/catalog`, decode(decodeRssCatalog), signal,
    ),
    listRssArticles: (query = {}, signal) => transport.request(
      `${BASE}/articles${articleQuery(query, transport.contractError)}`,
      decode(decodeRssArticlePage),
      signal,
    ),
    readRssSyncStatus: (signal) => transport.request(
      `${BASE}/sync-status`, decode(decodeRssSyncStatus), signal,
    ),
  };
}

function articleQuery(query: RssArticleQuery, contractError: () => Error): string {
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) throw contractError();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw contractError();
  if (
    query.sourceGroup !== undefined
    && !RSS_SOURCE_GROUPS.includes(query.sourceGroup)
  ) throw contractError();
  if (
    query.category !== undefined
    && (
      query.category.trim().length === 0
      || [...query.category].length > 500
      || query.category.includes("\0")
    )
  ) throw contractError();
  const params = new URLSearchParams();
  params.set("offset", String(offset));
  params.set("limit", String(limit));
  if (query.sourceGroup !== undefined) params.set("sourceGroup", query.sourceGroup);
  if (query.category !== undefined) params.set("category", query.category);
  return `?${params.toString()}`;
}
