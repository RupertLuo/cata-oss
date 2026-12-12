import { decodeFailureSnapshot, type FailureSnapshot } from "../../app-failure";

export interface RssCategoryResource {
  category: string;
  sortOrder: number;
  sourceCount: number;
}

export const RSS_SOURCE_GROUPS = ["CHINA", "GLOBAL"] as const;
export type RssSourceGroupResource = typeof RSS_SOURCE_GROUPS[number];

export interface RssSourceResource {
  sourceId: string;
  name: string;
  category: string;
  sourceGroup: RssSourceGroupResource | null;
  sortOrder: number;
  active: boolean;
  lastSuccessAtMs: number | null;
  lastErrorCode: string | null;
  lastFailure?: FailureSnapshot | null;
}

export interface RssCatalogResource {
  categories: RssCategoryResource[];
  sources: RssSourceResource[];
}

export interface RssArticleResource {
  articleId: string;
  sourceId: string;
  sourceName: string;
  category: string;
  originalUrl: string;
  title: string;
  author: string | null;
  publishedAtMs: number | null;
  firstSeenAtMs: number;
}

export interface RssArticlePageResource {
  data: RssArticleResource[];
  nextOffset: number | null;
}

export type RssSyncStatusKindResource =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "offline"
  | "failed";

export interface RssSyncStatusResource {
  status: RssSyncStatusKindResource;
  completed: number;
  total: number;
  succeeded: number;
  failed: number;
  articleDiscovered: number;
  lastSuccessAtMs: number | null;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
}

export interface RssArticleQuery {
  sourceGroup?: RssSourceGroupResource;
  category?: string;
  offset?: number;
  limit?: number;
}

export function decodeRssCatalog(value: unknown): RssCatalogResource {
  const root = exact(value, ["categories", "sources"]);
  const categories = array(root.categories, 500).map((value) => {
    const item = exact(value, ["category", "sortOrder", "sourceCount"]);
    return {
      category: boundedString(item.category, 500),
      sortOrder: nonNegativeInteger(item.sortOrder),
      sourceCount: nonNegativeInteger(item.sourceCount),
    };
  });
  const sources = array(root.sources, 10_000).map((value) => {
    const includesFailure = record(value) && Object.hasOwn(value, "lastFailure");
    const item = exact(value, [
      "sourceId", "name", "category", "sourceGroup", "sortOrder", "active", "lastSuccessAtMs",
      "lastErrorCode", ...(includesFailure ? ["lastFailure"] : []),
    ]);
    const lastFailure = decodeRssFailure(
      item.lastFailure,
      nullableBoundedString(item.lastErrorCode, 500),
      null,
    );
    return {
      sourceId: boundedString(item.sourceId, 500),
      name: boundedString(item.name, 500),
      category: boundedString(item.category, 500),
      sourceGroup: item.sourceGroup === null
        ? null
        : enumValue(item.sourceGroup, RSS_SOURCE_GROUPS),
      sortOrder: nonNegativeInteger(item.sortOrder),
      active: boolean(item.active),
      lastSuccessAtMs: nullableTimestamp(item.lastSuccessAtMs),
      lastErrorCode: nullableBoundedString(item.lastErrorCode, 500),
      ...(includesFailure || lastFailure !== null ? { lastFailure } : {}),
    };
  });
  if (new Set(categories.map((item) => item.category)).size !== categories.length) invalid();
  if (new Set(sources.map((item) => item.sourceId)).size !== sources.length) invalid();
  return { categories, sources };
}

export function decodeRssArticlePage(value: unknown): RssArticlePageResource {
  const root = exact(value, ["data", "nextOffset"]);
  const data = array(root.data, 200).map((value) => {
    const item = exact(value, [
      "articleId", "sourceId", "sourceName", "category", "originalUrl", "title", "author",
      "publishedAtMs", "firstSeenAtMs",
    ]);
    return {
      articleId: boundedString(item.articleId, 500),
      sourceId: boundedString(item.sourceId, 500),
      sourceName: boundedString(item.sourceName, 500),
      category: boundedString(item.category, 500),
      originalUrl: safeHttpUrl(item.originalUrl),
      title: boundedString(item.title, 4_000),
      author: nullableBoundedString(item.author, 1_000),
      publishedAtMs: nullableTimestamp(item.publishedAtMs),
      firstSeenAtMs: timestamp(item.firstSeenAtMs),
    };
  });
  if (new Set(data.map((item) => item.articleId)).size !== data.length) invalid();
  return { data, nextOffset: nullableNonNegativeInteger(root.nextOffset) };
}

export function decodeRssSyncStatus(value: unknown): RssSyncStatusResource {
  const includesFailure = record(value) && Object.hasOwn(value, "failure");
  const root = exact(value, [
    "status", "completed", "total", "succeeded", "failed", "articleDiscovered",
    "lastSuccessAtMs", "errorCode", ...(includesFailure ? ["failure"] : []),
  ]);
  const status = enumValue(root.status, SYNC_STATUSES);
  const completed = nonNegativeInteger(root.completed);
  const total = nonNegativeInteger(root.total);
  const succeeded = nonNegativeInteger(root.succeeded);
  const failed = nonNegativeInteger(root.failed);
  const articleDiscovered = nonNegativeInteger(root.articleDiscovered);
  const lastSuccessAtMs = nullableTimestamp(root.lastSuccessAtMs);
  const errorCode = nullableBoundedString(root.errorCode, 500);
  if (completed > total || succeeded + failed !== completed) invalid();
  if (status === "idle" && (
    completed !== 0 || total !== 0 || succeeded !== 0 || failed !== 0
    || articleDiscovered !== 0 || lastSuccessAtMs !== null || errorCode !== null
  )) invalid();
  if (status === "running" && errorCode !== null) invalid();
  if (status === "failed") {
    if (errorCode === null) invalid();
  } else if (status !== "running" && status !== "idle") {
    if (completed !== total || errorCode !== null) invalid();
    if (status === "completed" && failed !== 0) invalid();
    // `partial` does not imply a failed source. Local Backend also reports it when every source it
    // could reach succeeded but the registry (or every remote) was unavailable, so the sync covered
    // only part of what exists — see `classify_status` in `selected_channel/rss/poller.rs`. Treating
    // that as a contract violation rejected the event, and a rejected event costs a full
    // authoritative resync for every progress tick the poller emits while the upstream is down.
  }
  const failure = decodeRssFailure(root.failure, errorCode, null);
  return {
    status,
    completed,
    total,
    succeeded,
    failed,
    articleDiscovered,
    lastSuccessAtMs,
    errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
  };
}

function decodeRssFailure(
  value: unknown,
  code: string | null,
  occurredAtMs: number | null,
): FailureSnapshot | null {
  try {
    return decodeFailureSnapshot(value, {
      code,
      message: "The RSS synchronization failed.",
      action: "Review the error code and retry synchronization.",
      occurredAtMs,
    });
  } catch {
    return invalid();
  }
}

const SYNC_STATUSES = ["idle", "running", "completed", "partial", "offline", "failed"] as const;

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record);
  if (actual.length !== keys.length || !keys.every((key) => key in record)) invalid();
  return record;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

function boundedString(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) invalid();
  return value;
}

function nullableBoundedString(value: unknown, maximum: number): string | null {
  return value === null ? null : boundedString(value, maximum);
}

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function nullableNonNegativeInteger(value: unknown): number | null {
  return value === null ? null : nonNegativeInteger(value);
}

function timestamp(value: unknown): number {
  const result = nonNegativeInteger(value);
  if (result > 8_640_000_000_000_000) invalid();
  return result;
}

function nullableTimestamp(value: unknown): number | null {
  return value === null ? null : timestamp(value);
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalid();
  return value;
}

function safeHttpUrl(value: unknown): string {
  const raw = boundedString(value, 8_192);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return invalid();
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hash !== ""
  ) invalid();
  return raw;
}

function enumValue<const T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) invalid();
  return value as T;
}

function invalid(): never {
  throw new Error("Invalid RSS response contract.");
}
