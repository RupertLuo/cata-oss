import { describe, expect, it, vi } from "vitest";

import {
  decodeRssArticlePage,
  decodeRssCatalog,
  decodeRssSyncStatus,
  type RssArticlePageResource,
  type RssCatalogResource,
  type RssSyncStatusResource,
} from "./contracts";
import { createRssClient } from "./client";

const catalog: RssCatalogResource = {
  categories: [{ category: "宏观", sortOrder: 0, sourceCount: 1 }],
  sources: [{
    sourceId: "source-a",
    name: "来源甲",
    category: "宏观",
    sourceGroup: "CHINA",
    sortOrder: 0,
    active: true,
    lastSuccessAtMs: 10,
    lastErrorCode: null,
  }],
};

const articles: RssArticlePageResource = {
  data: [{
    articleId: "rss-1",
    sourceId: "source-a",
    sourceName: "来源甲",
    category: "宏观",
    originalUrl: "https://news.example/1",
    title: "文章一",
    author: null,
    publishedAtMs: 10,
    firstSeenAtMs: 11,
  }],
  nextOffset: null,
};

const syncStatus: RssSyncStatusResource = {
  status: "completed",
  completed: 1,
  total: 1,
  succeeded: 1,
  failed: 0,
  articleDiscovered: 1,
  lastSuccessAtMs: 12,
  errorCode: null,
};

describe("RssClient", () => {
  it("exposes only the three read calls with exact query ordering", async () => {
    const requests: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const values = [catalog, articles, syncStatus];
    const request = async <T>(
      path: string,
      decode: (value: unknown) => T,
      signal?: AbortSignal,
    ): Promise<T> => {
      requests.push(path);
      signals.push(signal);
      return decode(values.shift());
    };
    const client = createRssClient({ request, contractError: () => new Error("contract") });
    const signal = new AbortController().signal;

    await client.readRssCatalog();
    await client.listRssArticles({
      sourceGroup: "CHINA",
      category: "宏观",
      offset: 0,
      limit: 50,
    }, signal);
    await client.readRssSyncStatus();

    expect(requests).toEqual([
      "/v1/selected-channel/rss/catalog",
      "/v1/selected-channel/rss/articles?offset=0&limit=50&sourceGroup=CHINA&category=%E5%AE%8F%E8%A7%82",
      "/v1/selected-channel/rss/sync-status",
    ]);
    expect(signals[1]).toBe(signal);
    expect(Object.keys(client).sort()).toEqual([
      "listRssArticles", "readRssCatalog", "readRssSyncStatus",
    ]);
  });

  it("rejects unsafe or oversized article queries before transport", () => {
    const requestMock = vi.fn();
    const request = requestMock as unknown as Parameters<typeof createRssClient>[0]["request"];
    const client = createRssClient({ request, contractError: () => new Error("contract") });
    expect(() => client.listRssArticles({ limit: 201 })).toThrow("contract");
    expect(() => client.listRssArticles({ offset: -1 })).toThrow("contract");
    expect(() => client.listRssArticles({ category: "" })).toThrow("contract");
    expect(() => client.listRssArticles({ category: "  " })).toThrow("contract");
    expect(() => client.listRssArticles({ category: "宏观\0产业" })).toThrow("contract");
    expect(() => client.listRssArticles({ category: "a".repeat(501) })).toThrow("contract");
    expect(() => client.listRssArticles({ sourceGroup: "china" as "CHINA" })).toThrow("contract");
    expect(() => client.listRssArticles({ sourceGroup: "MARS" as "CHINA" })).toThrow("contract");
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("RSS response contracts", () => {
  it("decodes exact valid resources", () => {
    expect(decodeRssCatalog(catalog)).toEqual(catalog);
    const legacyCatalog = {
      ...catalog,
      sources: [{ ...catalog.sources[0], sourceGroup: null }],
    };
    expect(decodeRssCatalog(legacyCatalog)).toEqual(legacyCatalog);
    expect(decodeRssArticlePage(articles)).toEqual(articles);
    expect(decodeRssSyncStatus(syncStatus)).toEqual(syncStatus);
    // Local Backend reports `partial` without a failed source when every source it could reach
    // succeeded but the registry (or every remote) was unavailable. Rejecting it costs a full
    // authoritative resync per progress tick for as long as the upstream stays down.
    const registryOfflinePartial: RssSyncStatusResource = {
      ...syncStatus,
      status: "partial",
      failed: 0,
    };
    expect(decodeRssSyncStatus(registryOfflinePartial)).toEqual(registryOfflinePartial);
  });

  it("rejects unknown and missing fields, unsafe URLs, long values, and inconsistent counts", () => {
    const invalid = [
      () => decodeRssCatalog({ ...catalog, unknown: true }),
      () => decodeRssCatalog({ categories: catalog.categories }),
      () => decodeRssCatalog({
        ...catalog,
        sources: [{
          sourceId: "source-a",
          name: "来源甲",
          category: "宏观",
          sortOrder: 0,
          active: true,
          lastSuccessAtMs: 10,
          lastErrorCode: null,
        }],
      }),
      () => decodeRssCatalog({
        ...catalog,
        sources: [{ ...catalog.sources[0], sourceGroup: "china" }],
      }),
      () => decodeRssCatalog({
        ...catalog,
        sources: [{ ...catalog.sources[0], sourceGroup: "MARS" }],
      }),
      () => decodeRssCatalog({
        ...catalog,
        sources: [{ ...catalog.sources[0], name: "a".repeat(501) }],
      }),
      () => decodeRssArticlePage({
        ...articles,
        data: [{ ...articles.data[0], originalUrl: "file:///tmp/private" }],
      }),
      () => decodeRssArticlePage({
        ...articles,
        data: [{ ...articles.data[0], title: "a".repeat(4_001) }],
      }),
      () => decodeRssArticlePage({
        ...articles,
        data: [{ ...articles.data[0], firstSeenAtMs: Number.MAX_SAFE_INTEGER }],
      }),
      () => decodeRssSyncStatus({ ...syncStatus, succeeded: 0 }),
      () => decodeRssSyncStatus({ ...syncStatus, status: "failed", errorCode: null }),
    ];
    for (const decode of invalid) expect(decode).toThrow();
  });
});
