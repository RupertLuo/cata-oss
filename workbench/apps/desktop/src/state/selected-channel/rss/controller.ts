import type { AccountSnapshot } from "../../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type { RssClient } from "../../../local-backend/selected-channel/rss";
import { LocalApiError } from "../../../local-backend/local-api-client";
import type {
  RssArticlePageResource,
  RssArticleQuery,
  RssArticleResource,
  RssSourceGroupResource,
} from "../../../local-backend/selected-channel/rss/contracts";
import type { WorkbenchStore } from "../../workbench-store";
import { availableSourceGroups, categoriesForSourceGroup } from "./filters";
import { initialRssChannelState } from "./state";

interface RssFilters {
  sourceGroup: RssSourceGroupResource | null;
  category: string | null;
}

interface ReadEpoch {
  lifecycle: object;
  identity: string;
  serviceInstanceId: string;
}

const MAX_RETAINED_ARTICLE_PAGES = 5;

export class RssChannelController {
  readonly #client: RssClient;
  readonly #store: WorkbenchStore;
  #catalogGeneration = 0;
  #articleGeneration = 0;
  #syncGeneration = 0;
  #readLifecycle: object = {};
  #articleAbort: AbortController | null = null;
  #retainedArticlePages = 0;

  constructor(client: RssClient, store: WorkbenchStore) {
    this.#client = client;
    this.#store = store;
  }

  invalidate(): void {
    this.#readLifecycle = {};
    this.#catalogGeneration += 1;
    this.#articleGeneration += 1;
    this.#syncGeneration += 1;
    this.#articleAbort?.abort();
    this.#articleAbort = null;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          catalogStatus: state.selectedChannel.rss.catalogStatus === "loading"
            ? "idle"
            : state.selectedChannel.rss.catalogStatus,
          articlesStatus: state.selectedChannel.rss.articlesStatus === "loading"
            ? (state.selectedChannel.rss.articles.length > 0 ? "ready" : "idle")
            : state.selectedChannel.rss.articlesStatus,
        },
      },
    }));
  }

  reset(): void {
    this.invalidate();
    this.#retainedArticlePages = 0;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: initialRssChannelState(),
      },
    }));
  }

  async load(): Promise<void> {
    const before = this.#store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null) {
      this.reset();
      return;
    }
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const catalogGeneration = ++this.#catalogGeneration;
    const articleGeneration = ++this.#articleGeneration;
    const syncGeneration = ++this.#syncGeneration;
    const articleAbort = this.#beginArticleRequest();
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          catalogStatus: "loading",
          articlesStatus: "loading",
        },
      },
    }));
    try {
      const [catalogResult, syncStatusResult] = await Promise.allSettled([
        this.#client.readRssCatalog(),
        this.#client.readRssSyncStatus(),
      ]);
      const catalogCurrent = this.#readIsCurrent(
        "catalog",
        catalogGeneration,
        epoch,
      );
      const syncCurrent = this.#readIsCurrent("sync", syncGeneration, epoch);
      const articlesCurrent = !articleAbort.signal.aborted && this.#readIsCurrent(
        "articles",
        articleGeneration,
        epoch,
      );
      if (!catalogCurrent && !syncCurrent && !articlesCurrent) return;
      this.#store.setState((state) => ({
        selectedChannel: {
          ...state.selectedChannel,
          rss: {
            ...state.selectedChannel.rss,
            ...(catalogCurrent && catalogResult.status === "fulfilled" ? {
              catalog: catalogResult.value,
              catalogStatus: "ready" as const,
              catalogFailure: null,
            } : catalogCurrent ? {
              catalogStatus: "error" as const,
              catalogFailure: rssFailure(
                settledReason(catalogResult),
                "rss_catalog_failed",
                "The RSS catalog could not be loaded.",
                "Retry loading the RSS catalog.",
              ),
            } : {}),
            ...(syncCurrent && syncStatusResult.status === "fulfilled" ? {
              syncStatus: syncStatusResult.value,
              syncStatusFailure: null,
            } : syncCurrent ? {
              syncStatusFailure: rssFailure(
                settledReason(syncStatusResult),
                "rss_sync_status_failed",
                "RSS sync status could not be loaded.",
                "Retry loading RSS sync status.",
              ),
            } : {}),
            ...(catalogCurrent && catalogResult.status === "rejected" && articlesCurrent ? {
              articlesStatus: state.selectedChannel.rss.articles.length > 0
                ? "ready" as const
                : "idle" as const,
            } : {}),
          },
        },
      }));
      if (catalogCurrent && catalogResult.status === "rejected") {
        throw catalogResult.reason;
      }
      if (catalogResult.status !== "fulfilled" || !articlesCurrent) {
        if (syncCurrent && syncStatusResult.status === "rejected") {
          throw syncStatusResult.reason;
        }
        return;
      }
      const catalog = catalogResult.value;
      const previous = this.#store.getState().selectedChannel.rss;
      const sourceGroup = previous.sourceGroup !== null
        && availableSourceGroups(catalog).has(previous.sourceGroup)
        ? previous.sourceGroup
        : null;
      const categories = categoriesForSourceGroup(catalog, sourceGroup);
      const previousCategory = previous.category;
      const category = previousCategory !== null
        && categories.some((item) => item.category === previousCategory)
        ? previousCategory
        : null;
      const filters = { sourceGroup, category };
      const [articlesResult] = await Promise.allSettled([
        this.#client.listRssArticles(articleQuery(filters, 0), articleAbort.signal)
          .then((page) => {
            validatePageProgress(page.nextOffset, 0);
            return page;
          }),
      ]);
      if (!this.#readIsCurrent("articles", articleGeneration, epoch)) return;
      this.#store.setState((state) => ({
        selectedChannel: {
          ...state.selectedChannel,
          rss: {
            ...state.selectedChannel.rss,
            sourceGroup,
            category,
            ...(articlesResult.status === "fulfilled" ? {
              articles: articlesResult.value.data,
              nextOffset: cappedNextOffset(articlesResult.value.nextOffset, 1),
              articlesCapped: false,
              articlesStatus: "ready" as const,
              articlesFailure: null,
            } : {
              articlesStatus: "error" as const,
              articlesFailure: rssFailure(
                articlesResult.reason,
                "rss_articles_failed",
                "RSS articles could not be loaded.",
                "Retry loading RSS articles.",
              ),
            }),
          },
        },
      }));
      if (articlesResult.status === "fulfilled") this.#retainedArticlePages = 1;
      if (articlesResult.status === "rejected") throw articlesResult.reason;
      if (syncCurrent && syncStatusResult.status === "rejected") {
        throw syncStatusResult.reason;
      }
    } finally {
      if (this.#articleAbort === articleAbort) this.#articleAbort = null;
    }
  }

  setCategory(category: string | null): Promise<RssArticlePageResource> {
    const current = this.#store.getState().selectedChannel.rss;
    return this.#reload({ sourceGroup: current.sourceGroup, category }, false);
  }

  setSourceGroup(sourceGroup: RssSourceGroupResource | null): Promise<RssArticlePageResource> {
    const current = this.#store.getState().selectedChannel.rss;
    const categories = categoriesForSourceGroup(current.catalog, sourceGroup);
    const category = current.category !== null
      && categories.some((item) => item.category === current.category)
      ? current.category
      : null;
    return this.#reload({ sourceGroup, category }, false);
  }

  loadMore(): Promise<RssArticlePageResource> {
    const current = this.#store.getState().selectedChannel.rss;
    return this.#reload({
      sourceGroup: current.sourceGroup,
      category: current.category,
    }, true);
  }

  async #reload(filters: RssFilters, append: boolean): Promise<RssArticlePageResource> {
    const before = this.#store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null) {
      throw selectedChannelUnavailable();
    }
    if (append && this.#retainedArticlePages >= MAX_RETAINED_ARTICLE_PAGES) {
      return { data: [], nextOffset: null };
    }
    const generation = ++this.#articleGeneration;
    const epoch = this.#readEpoch(before.account, before.serviceInstanceId);
    const offset = append ? before.selectedChannel.rss.nextOffset : 0;
    if (append && offset === null) return { data: [], nextOffset: null };
    const articleAbort = this.#beginArticleRequest();
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        rss: {
          ...state.selectedChannel.rss,
          articlesStatus: "loading",
        },
      },
    }));
    try {
      const page = await this.#client.listRssArticles(
        articleQuery(filters, offset ?? 0),
        articleAbort.signal,
      );
      validatePageProgress(page.nextOffset, offset ?? 0);
      if (this.#readIsCurrent("articles", generation, epoch)) {
        const retainedPages = append ? this.#retainedArticlePages + 1 : 1;
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            rss: {
              ...state.selectedChannel.rss,
              articles: append
                ? mergeRssArticles(state.selectedChannel.rss.articles, page.data)
                : page.data,
              nextOffset: cappedNextOffset(page.nextOffset, retainedPages),
              articlesCapped: retainedPages >= MAX_RETAINED_ARTICLE_PAGES
                && page.nextOffset !== null,
              sourceGroup: filters.sourceGroup,
              category: filters.category,
              articlesStatus: "ready",
              articlesFailure: null,
            },
          },
        }));
        this.#retainedArticlePages = retainedPages;
      }
      return page;
    } catch (error) {
      if (!articleAbort.signal.aborted && this.#readIsCurrent(
        "articles",
        generation,
        epoch,
      )) {
        this.#store.setState((state) => ({
          selectedChannel: {
            ...state.selectedChannel,
            rss: {
              ...state.selectedChannel.rss,
              articlesStatus: "error",
              articlesFailure: rssFailure(
                error,
                "rss_articles_failed",
                "RSS articles could not be loaded.",
                "Retry loading RSS articles.",
              ),
            },
          },
        }));
      }
      if (!articleAbort.signal.aborted) throw error;
      return { data: [], nextOffset: null };
    } finally {
      if (this.#articleAbort === articleAbort) this.#articleAbort = null;
    }
  }

  #beginArticleRequest(): AbortController {
    this.#articleAbort?.abort();
    const controller = new AbortController();
    this.#articleAbort = controller;
    return controller;
  }

  #readEpoch(account: AccountSnapshot, serviceInstanceId: string): ReadEpoch {
    return {
      lifecycle: this.#readLifecycle,
      identity: accountIdentity(account),
      serviceInstanceId,
    };
  }

  #readIsCurrent(
    lane: "catalog" | "articles" | "sync",
    generation: number,
    epoch: ReadEpoch,
  ): boolean {
    const current = this.#store.getState();
    const currentGeneration = lane === "catalog"
      ? this.#catalogGeneration
      : lane === "articles"
        ? this.#articleGeneration
        : this.#syncGeneration;
    return generation === currentGeneration
      && epoch.lifecycle === this.#readLifecycle
      && accountIdentity(current.account) === epoch.identity
      && current.account.access === "active"
      && current.serviceInstanceId === epoch.serviceInstanceId;
  }
}

function cappedNextOffset(nextOffset: number | null, retainedPages: number): number | null {
  return retainedPages >= MAX_RETAINED_ARTICLE_PAGES ? null : nextOffset;
}

function validatePageProgress(nextOffset: number | null, requestedOffset: number): void {
  if (nextOffset !== null && nextOffset <= requestedOffset) {
    throw LocalApiError.contract();
  }
}

function articleQuery(filters: RssFilters, offset: number): RssArticleQuery {
  return {
    offset,
    limit: 50,
    ...(filters.sourceGroup === null ? {} : { sourceGroup: filters.sourceGroup }),
    ...(filters.category === null ? {} : { category: filters.category }),
  };
}

function accountIdentity(account: AccountSnapshot): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function mergeRssArticles(
  current: RssArticleResource[],
  incoming: RssArticleResource[],
): RssArticleResource[] {
  const byId = new Map(current.map((article) => [article.articleId, article]));
  for (const article of incoming) byId.set(article.articleId, article);
  return [...byId.values()];
}

function selectedChannelUnavailable(): LocalApiError {
  return new LocalApiError(401, {
    code: "account_required",
    message: "Cata sign-in is required.",
    action: "Sign in and retry.",
  });
}

function rssFailure(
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
  return failure.code === "rss_unavailable"
    ? {
        ...failure,
        message: "行业信息功能暂时不可用。",
        action: "请重启 Cata 后重试。",
      }
    : failure;
}

function settledReason(result: PromiseSettledResult<unknown>): unknown {
  return result.status === "rejected" ? result.reason : undefined;
}
