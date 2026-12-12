import { describe, expect, it, vi } from "vitest";

import type { AccountSnapshot } from "../../../local-backend/contracts";
import type { RssClient } from "../../../local-backend/selected-channel/rss";
import type {
  RssArticlePageResource,
  RssArticleResource,
  RssCatalogResource,
} from "../../../local-backend/selected-channel/rss/contracts";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createWorkbenchStore } from "../../workbench-store";
import { RssChannelController } from "./controller";

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  capabilities: [],
};

const catalog: RssCatalogResource = {
  categories: [
    { category: "宏观", sortOrder: 0, sourceCount: 2 },
    { category: "产业", sortOrder: 2, sourceCount: 1 },
    { category: "海外独有", sortOrder: 3, sourceCount: 1 },
  ],
  sources: [
    source("source-cn-macro", "宏观", "CHINA", 0),
    source("source-global-macro", "宏观", "GLOBAL", 1),
    source("source-cn-industry", "产业", "CHINA", 2),
    source("source-global-only", "海外独有", "GLOBAL", 3),
  ],
};

const first: RssArticleResource = {
  articleId: "rss-1",
  sourceId: "source-a",
  sourceName: "来源甲",
  category: "宏观",
  originalUrl: "https://news.example/1",
  title: "文章一",
  author: null,
  publishedAtMs: 10,
  firstSeenAtMs: 11,
};

const second: RssArticleResource = {
  ...first,
  articleId: "rss-2",
  originalUrl: "https://news.example/2",
  title: "文章二",
};

function client(overrides: Partial<RssClient> = {}): RssClient {
  return {
    readRssCatalog: vi.fn(async () => catalog),
    listRssArticles: vi.fn(async () => ({ data: [first], nextOffset: 1 })),
    readRssSyncStatus: vi.fn(async () => ({
      status: "idle",
      completed: 0,
      total: 0,
      succeeded: 0,
      failed: 0,
      articleDiscovered: 0,
      lastSuccessAtMs: null,
      errorCode: null,
    })),
    ...overrides,
  } as RssClient;
}

function activeStore() {
  const store = createWorkbenchStore();
  store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
  return store;
}

describe("RssChannelController", () => {
  it("retains catalog and article diagnostics in separate read lanes", async () => {
    const catalogFailure = diagnosticFailure("rss_catalog_unavailable", "Catalog unavailable.");
    const articleFailure = diagnosticFailure("rss_articles_unavailable", "Articles unavailable.");
    const store = activeStore();
    const controller = new RssChannelController(client({
      readRssCatalog: vi.fn().mockRejectedValueOnce(catalogFailure).mockResolvedValue(catalog),
      listRssArticles: vi.fn().mockRejectedValue(articleFailure),
    }), store);

    await expect(controller.load()).rejects.toBe(catalogFailure);
    expect(store.getState().selectedChannel.rss.catalogFailure).toMatchObject({
      status: 503,
      code: "rss_catalog_unavailable",
      diagnostic: { rawCode: "raw_rss_catalog_unavailable" },
    });

    await expect(controller.load()).rejects.toBe(articleFailure);
    expect(store.getState().selectedChannel.rss.articlesFailure).toMatchObject({
      status: 503,
      code: "rss_articles_unavailable",
      diagnostic: { rawCode: "raw_rss_articles_unavailable" },
    });
    expect(store.getState().selectedChannel.rss.catalogFailure).toBeNull();
  });

  it("presents rss_unavailable while retaining local articles and allowing retry", async () => {
    const unavailable = diagnosticFailure("rss_unavailable", "RSS unavailable.");
    const readCatalog = vi.fn()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(catalog);
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: { ...state.selectedChannel.rss, articles: [first], articlesStatus: "ready" },
      },
    }));
    const controller = new RssChannelController(client({ readRssCatalog: readCatalog }), store);

    await expect(controller.load()).rejects.toBe(unavailable);

    expect(store.getState().selectedChannel.rss).toMatchObject({
      articles: [first],
      articlesStatus: "ready",
      catalogStatus: "error",
      catalogFailure: {
        status: 503,
        code: "rss_unavailable",
        message: "行业信息功能暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "raw_rss_unavailable",
          rawMessage: "RSS unavailable. Raw detail.",
          rawAction: null,
        },
      },
    });

    await controller.load();
    expect(store.getState().selectedChannel.rss.catalogFailure).toBeNull();
    expect(readCatalog).toHaveBeenCalledTimes(2);
  });

  it("loads catalog, first page, and sync status", async () => {
    const api = client();
    const store = activeStore();
    await new RssChannelController(api, store).load();
    expect(api.listRssArticles).toHaveBeenCalledWith(
      { offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.rss).toMatchObject({
      catalog,
      articles: [first],
      nextOffset: 1,
      sourceGroup: null,
      category: null,
      catalogStatus: "ready",
      articlesStatus: "ready",
    });
  });

  it("retains at most five article pages and resets the cap for a filter reload", async () => {
    const listRssArticles = vi.fn(async ({ offset }: { offset: number }) => ({
      data: [{ ...first, articleId: `rss-${offset}` }],
      nextOffset: offset + 50,
    }));
    const store = activeStore();
    const controller = new RssChannelController(client({ listRssArticles }), store);

    await controller.setCategory(null);
    for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) await controller.loadMore();
    await controller.loadMore();

    expect(listRssArticles).toHaveBeenCalledTimes(5);
    expect(store.getState().selectedChannel.rss.nextOffset).toBeNull();
    expect(store.getState().selectedChannel.rss.articlesCapped).toBe(true);
    expect(store.getState().selectedChannel.rss.articles).toHaveLength(5);

    await controller.setCategory("宏观");
    expect(listRssArticles).toHaveBeenCalledTimes(6);
    expect(store.getState().selectedChannel.rss.articles).toHaveLength(1);
    expect(store.getState().selectedChannel.rss.articlesCapped).toBe(false);
  });

  it("rejects a backward offset without changing retained pagination state", async () => {
    const listRssArticles = vi.fn()
      .mockResolvedValueOnce({ data: [first], nextOffset: 50 })
      .mockResolvedValueOnce({ data: [second], nextOffset: 25 })
      .mockImplementation(async ({ offset }: { offset: number }) => ({
        data: [{ ...second, articleId: `rss-${offset}` }],
        nextOffset: offset + 50,
      }));
    const store = activeStore();
    const controller = new RssChannelController(client({ listRssArticles }), store);

    await controller.setCategory(null);
    const before = store.getState().selectedChannel.rss;
    await expect(controller.loadMore()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    const rejected = store.getState().selectedChannel.rss;
    expect(rejected.articles).toBe(before.articles);
    expect(rejected.nextOffset).toBe(50);
    expect(rejected.articlesCapped).toBe(false);

    for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) await controller.loadMore();
    await controller.loadMore();
    expect(listRssArticles).toHaveBeenCalledTimes(6);
    expect(store.getState().selectedChannel.rss.articles).toHaveLength(5);
    expect(store.getState().selectedChannel.rss).toMatchObject({
      nextOffset: null,
      articlesCapped: true,
    });
  });

  it("changes region atomically and retains an available category", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: { ...state.selectedChannel.rss, catalog, articles: [first], category: "宏观" },
      },
    }));
    const api = client({
      listRssArticles: vi.fn(async () => ({ data: [second], nextOffset: null })),
    });

    await new RssChannelController(api, store).setSourceGroup("CHINA");

    expect(api.listRssArticles).toHaveBeenCalledWith(
      { sourceGroup: "CHINA", category: "宏观", offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.rss).toMatchObject({
      sourceGroup: "CHINA",
      category: "宏观",
      articles: [second],
    });
  });

  it("resets a category that is absent from the next region", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          catalog,
          sourceGroup: "GLOBAL",
          category: "海外独有",
        },
      },
    }));
    const api = client();

    await new RssChannelController(api, store).setSourceGroup("CHINA");

    expect(api.listRssArticles).toHaveBeenCalledWith(
      { sourceGroup: "CHINA", offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.rss).toMatchObject({
      sourceGroup: "CHINA",
      category: null,
    });
  });

  it("sets category only after success and keeps visible rows on failure", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: { ...state.selectedChannel.rss, catalog, articles: [first], category: null },
      },
    }));
    const api = client({
      listRssArticles: vi.fn().mockRejectedValue(new Error("offline")),
    });
    const controller = new RssChannelController(api, store);
    await expect(controller.setCategory("宏观")).rejects.toThrow("offline");
    expect(store.getState().selectedChannel.rss).toMatchObject({
      articles: [first],
      category: null,
      articlesStatus: "error",
    });
  });

  it("aborts a prior category request when a region change supersedes it", async () => {
    const firstRequest = deferred<RssArticlePageResource>();
    const api = client({
      listRssArticles: vi.fn()
        .mockImplementationOnce((_query, signal: AbortSignal) => {
          expect(signal.aborted).toBe(false);
          return firstRequest.promise;
        })
        .mockResolvedValueOnce({ data: [second], nextOffset: null }),
    });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: { ...state.selectedChannel.rss, catalog },
      },
    }));
    const controller = new RssChannelController(api, store);
    const stale = controller.setCategory("宏观");
    const current = controller.setSourceGroup("GLOBAL");
    firstRequest.resolve({ data: [first], nextOffset: null });
    await Promise.all([stale, current]);
    expect(store.getState().selectedChannel.rss).toMatchObject({
      sourceGroup: "GLOBAL",
      category: null,
      articles: [second],
    });
    const signals = vi.mocked(api.listRssArticles).mock.calls.map((call) => call[1]);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("loads more with duplicate suppression", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          articles: [first],
          sourceGroup: "CHINA",
          category: "宏观",
          nextOffset: 1,
        },
      },
    }));
    const api = client({
      listRssArticles: vi.fn(async () => ({ data: [first, second], nextOffset: null })),
    });
    await new RssChannelController(api, store).loadMore();
    expect(api.listRssArticles).toHaveBeenCalledWith(
      { sourceGroup: "CHINA", category: "宏观", offset: 1, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.rss.articles).toEqual([first, second]);
  });

  it("preserves both successful filters and visible rows when a region request fails", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          catalog,
          articles: [first],
          sourceGroup: "GLOBAL",
          category: "宏观",
        },
      },
    }));
    const api = client({ listRssArticles: vi.fn().mockRejectedValue(new Error("offline")) });

    await expect(new RssChannelController(api, store).setSourceGroup("CHINA"))
      .rejects.toThrow("offline");

    expect(store.getState().selectedChannel.rss).toMatchObject({
      articles: [first],
      sourceGroup: "GLOBAL",
      category: "宏观",
      articlesStatus: "error",
    });
  });

  it("falls back from a removed region before validating its category", async () => {
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: { ...state.selectedChannel.rss, sourceGroup: "CHINA", category: "产业" },
      },
    }));
    const api = client({
      readRssCatalog: vi.fn(async () => ({
        categories: [{ category: "产业", sortOrder: 0, sourceCount: 1 }],
        sources: [source("global-industry", "产业", "GLOBAL", 0)],
      })),
    });
    await new RssChannelController(api, store).load();
    expect(api.listRssArticles).toHaveBeenCalledWith(
      { category: "产业", offset: 0, limit: 50 },
      expect.any(AbortSignal),
    );
    expect(store.getState().selectedChannel.rss).toMatchObject({
      sourceGroup: null,
      category: "产业",
    });
  });

  it("does not commit after account or service epoch invalidation", async () => {
    const pending = deferred<RssCatalogResource>();
    const store = activeStore();
    const controller = new RssChannelController(client({
      readRssCatalog: vi.fn(() => pending.promise),
    }), store);
    const load = controller.load();
    store.setState({
      account: { authenticated: false, access: "signedOut", capabilities: [] },
      serviceInstanceId: "service-2",
    });
    controller.invalidate();
    pending.resolve(catalog);
    await load;
    expect(store.getState().selectedChannel.rss.catalog).toBeNull();
  });
});

function diagnosticFailure(code: string, message: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message,
    action: "Retry this exact RSS read.",
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${message} Raw detail.`,
      rawAction: null,
    },
  });

  it("keeps the catalog lane authoritative when a newer filter owns articles", async () => {
    const pendingCatalog = deferred<RssCatalogResource>();
    const pendingArticles = deferred<RssArticlePageResource>();
    const store = activeStore();
    const api = client({
      readRssCatalog: vi.fn(() => pendingCatalog.promise),
      listRssArticles: vi.fn(() => pendingArticles.promise),
    });
    const controller = new RssChannelController(api, store);

    const load = controller.load();
    const filtered = controller.setCategory("宏观");
    pendingArticles.resolve({ data: [second], nextOffset: null });
    await filtered;
    pendingCatalog.resolve(catalog);
    await load;

    expect(store.getState().selectedChannel.rss.catalog).toEqual(catalog);
    expect(store.getState().selectedChannel.rss.catalogStatus).toBe("ready");
    expect(store.getState().selectedChannel.rss.articles).toEqual([second]);
    expect(store.getState().selectedChannel.rss.articlesStatus).toBe("ready");
  });
}

function source(
  sourceId: string,
  category: string,
  sourceGroup: "CHINA" | "GLOBAL",
  sortOrder: number,
) {
  return {
    sourceId,
    name: sourceId,
    category,
    sourceGroup,
    sortOrder,
    active: true,
    lastSuccessAtMs: null,
    lastErrorCode: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}
