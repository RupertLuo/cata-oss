import { decodeFailureSnapshot, type FailureSnapshot } from "../../app-failure";

export class WechatContractError extends Error {
  constructor() {
    super("Wechat response contract is invalid.");
    this.name = "WechatContractError";
  }
}

export type WechatCategoryOrigin = "server" | "user" | "system";
export type WechatCategoryAssignment = "server" | "user";
export type WechatParseStatus = "pending" | "ready" | "failed";
export type WechatDownloadState = "notDownloaded" | "downloaded";

export interface WechatCategoryResource {
  categoryId: string;
  serverCategoryId: number | null;
  serverName: string | null;
  displayName: string;
  origin: WechatCategoryOrigin;
  localSortOrder: number;
  hidden: boolean;
}

export interface WechatAccountResource {
  accountId: string;
  fakeid: string;
  nickname: string;
  alias: string;
  avatarAvailable: boolean;
  discoveryUrl: string | null;
  serverCategoryId: number | null;
  categoryId: string;
  categoryAssignment: WechatCategoryAssignment;
  subscribed: boolean;
  serverPresent: boolean;
  syncState: "waitingFirstSync" | "current" | "catchingUp" | "retrying";
  lastUpdateAttemptAtMs: number | null;
  lastUpdateSuccessAtMs: number | null;
  lastUpdateError: string | null;
  lastUpdateFailure?: FailureSnapshot | null;
}

export interface WechatCatalogResource {
  categories: WechatCategoryResource[];
  accounts: WechatAccountResource[];
}

export interface WechatSearchCandidateResource {
  fakeid: string;
  nickname: string;
  alias: string;
  avatarAvailable: boolean;
  sourceState: "preset" | "userAdded" | "new";
}

export interface WechatSearchResource {
  data: WechatSearchCandidateResource[];
}

export type WechatSubscribeRequest =
  | { kind: "catalog"; accountId: string }
  | { kind: "search"; fakeid: string };

export interface WechatSubscriptionRequest {
  subscribed: boolean;
  clearHistory: boolean;
}

export interface WechatCategoryAssignmentRequest {
  categoryId: string | null;
  followServer: boolean;
}

export interface WechatCategoryCreateRequest {
  displayName: string;
}

export type WechatCategoryUpdateRequest = WechatCategoryCreateRequest;

export interface WechatCategoryReorderRequest {
  categoryIds: string[];
}

export interface WechatArticleResource {
  articleId: string;
  accountId: string;
  // Older Local Backends omit this projection; preset accounts still use the catalog.
  accountName?: string;
  originalUrl: string;
  title: string | null;
  summary: string | null;
  publishedAtMs: number | null;
  discoveredAtMs: number;
  parseStatus: WechatParseStatus;
  parseError: string | null;
  downloadState: WechatDownloadState;
}

export type WechatArticleSort =
  | "publishedNewest"
  | "publishedOldest"
  | "discoveredNewest"
  | "discoveredOldest";

export interface WechatArticleFilters {
  categoryId?: string;
  accountId?: string;
  downloadState?: WechatDownloadState;
  sort?: WechatArticleSort;
}

export interface WechatArticleQuery extends WechatArticleFilters {
  offset?: number;
  limit?: number;
}

export interface WechatArticlePageResource {
  data: WechatArticleResource[];
  nextOffset: number | null;
}

export interface WechatRefreshResultResource {
  accountId: string;
  succeeded: boolean;
  articleDiscovered: number;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
}

export interface WechatRefreshResource {
  accountTotal: number;
  accountSucceeded: number;
  accountFailed: number;
  articleDiscovered: number;
  results: WechatRefreshResultResource[];
}

export type WechatRefreshStatusKind =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "offline"
  | "failed";
export type WechatRefreshPhase = "feeds" | "metadata";

export interface WechatRefreshStatusResource {
  status: WechatRefreshStatusKind;
  phase: WechatRefreshPhase | null;
  completed: number;
  total: number;
  summary: WechatRefreshResource | null;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
}

export interface WechatContentResource {
  html: string;
}

export interface WechatArticleLinkSubscriptionRequest {
  articleUrl: string;
}

export type WechatSubscriptionOperationState =
  | "queued"
  | "resolving"
  | "following"
  | "active"
  | "failed"
  | "cancelled";

export interface WechatSubscriptionQuotaResource {
  used: number;
  limit: number;
}

export interface WechatHubSourceResource {
  sourceId: string;
  displayName: string;
  state: "provisioning" | "active" | "dormant" | "failed" | "quarantined";
}

export interface WechatHubMembershipResource {
  source: WechatHubSourceResource;
  origin: "preset" | "userLink";
  createdAtMs: number;
}

export interface WechatHubMembershipListResource {
  data: WechatHubMembershipResource[];
  quota: WechatSubscriptionQuotaResource;
}

export interface WechatHubErrorResource {
  code:
    | "wechat_subscription_quota_exceeded"
    | "idempotency_conflict"
    | "invalid_wechat_article_link"
    | "queue_paused"
    | "device_unavailable"
    | "source_identity_conflict"
    | "rate_limited";
  message: string;
  retryable: boolean;
}

export interface WechatSubscriptionOperationResource {
  operationId: string;
  state: WechatSubscriptionOperationState;
  source: WechatHubSourceResource | null;
  quota: WechatSubscriptionQuotaResource;
  message: string;
  retryAfterSeconds: number | null;
  error: WechatHubErrorResource | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WechatSubscriptionOperationListResource {
  data: WechatSubscriptionOperationResource[];
}

export interface WechatSubscriptionNotificationResource {
  notificationId: string;
  operationId: string;
  eventType: "subscription_succeeded" | "subscription_failed";
  title: string;
  message: string;
  source: WechatHubSourceResource | null;
  error: WechatHubErrorResource | null;
  createdAtMs: number;
  seenAtMs: number | null;
}

export interface WechatSubscriptionNotificationListResource {
  data: WechatSubscriptionNotificationResource[];
}

export interface WechatSubscriptionNotificationSeenResource {
  notificationId: string;
  seenAtMs: number;
}

export interface WechatSubscriptionToastReceiptResource {
  notificationId: string;
  claimed: boolean;
}

export function decodeWechatCatalog(value: unknown): WechatCatalogResource {
  const root = exactRecord(value, ["categories", "accounts"]);
  if (
    !root
    || !Array.isArray(root.categories)
    || root.categories.length > 1_000
    || !Array.isArray(root.accounts)
    || root.accounts.length > 10_000
  ) invalid();
  return {
    categories: root.categories.map((value) => {
      const item = exactRecord(value, [
        "categoryId", "serverCategoryId", "serverName", "displayName", "origin",
        "localSortOrder", "hidden",
      ]);
      if (
        !item
        || !boundedString(item.categoryId, 200, false)
        || !(item.serverCategoryId === null || serverIdentifier(item.serverCategoryId))
        || !nullableBoundedString(item.serverName, 500)
        || !boundedString(item.displayName, 500, false)
        || !isOneOf(item.origin, ["server", "user", "system"])
        || !nonNegativeSafeInteger(item.localSortOrder)
        || typeof item.hidden !== "boolean"
      ) invalid();
      return item as unknown as WechatCategoryResource;
    }),
    accounts: root.accounts.map(decodeWechatAccount),
  };
}

function decodeWechatAccount(value: unknown): WechatAccountResource {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "lastUpdateFailure");
  const item = exactRecord(value, [
    "accountId", "fakeid", "nickname", "alias", "avatarAvailable", "discoveryUrl",
    "serverCategoryId", "categoryId", "categoryAssignment", "subscribed",
    "serverPresent", "syncState", "lastUpdateAttemptAtMs", "lastUpdateSuccessAtMs",
    "lastUpdateError", ...(includesFailure ? ["lastUpdateFailure"] : []),
  ]);
  if (
    !item
    || !boundedString(item.accountId, 200, false)
    || !boundedString(item.fakeid, 1_000, false)
    || !boundedString(item.nickname, 1_000, false)
    || !boundedString(item.alias, 1_000, true)
    || typeof item.avatarAvailable !== "boolean"
    || !nullableBoundedString(item.discoveryUrl, 8_192)
    || !(item.serverCategoryId === null || serverIdentifier(item.serverCategoryId))
    || !boundedString(item.categoryId, 200, false)
    || !isOneOf(item.categoryAssignment, ["server", "user"])
    || typeof item.subscribed !== "boolean"
    || typeof item.serverPresent !== "boolean"
    || !isOneOf(item.syncState, ["waitingFirstSync", "current", "catchingUp", "retrying"])
    || !nullableTimestamp(item.lastUpdateAttemptAtMs)
    || !nullableTimestamp(item.lastUpdateSuccessAtMs)
    || !nullableBoundedString(item.lastUpdateError, 200)
  ) invalid();
  const failure = decodeWechatFailure(
    item.lastUpdateFailure,
    item.lastUpdateError as string | null,
    item.lastUpdateAttemptAtMs as number | null,
  );
  return {
    ...(item as unknown as Omit<WechatAccountResource, "lastUpdateFailure">),
    ...(includesFailure || failure !== null ? { lastUpdateFailure: failure } : {}),
  };
}

export function decodeWechatSearch(value: unknown): WechatSearchResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 200) invalid();
  return {
    data: root.data.map((value) => {
      const item = exactRecord(value, [
        "fakeid", "nickname", "alias", "avatarAvailable", "sourceState",
      ]);
      if (
        !item
        || !boundedString(item.fakeid, 1_000, false)
        || !boundedString(item.nickname, 1_000, false)
        || !boundedString(item.alias, 1_000, true)
        || typeof item.avatarAvailable !== "boolean"
        || !isOneOf(item.sourceState, ["preset", "userAdded", "new"])
      ) invalid();
      return item as unknown as WechatSearchCandidateResource;
    }),
  };
}

export function decodeWechatArticlePage(value: unknown): WechatArticlePageResource {
  const root = exactRecord(value, ["data", "nextOffset"]);
  if (
    !root
    || !Array.isArray(root.data)
    || root.data.length > 200
    || !(root.nextOffset === null || nonNegativeSafeInteger(root.nextOffset))
  ) invalid();
  return {
    data: root.data.map(decodeWechatArticle),
    nextOffset: root.nextOffset as number | null,
  };
}

export function decodeWechatArticle(value: unknown): WechatArticleResource {
  const includesAccountName = isRecord(value) && Object.hasOwn(value, "accountName");
  const item = exactRecord(value, [
    "articleId", "accountId", "originalUrl", "title", "summary", "publishedAtMs",
    "discoveredAtMs", "parseStatus", "parseError", "downloadState",
    ...(includesAccountName ? ["accountName"] : []),
  ]);
  if (
    !item
    || !boundedString(item.articleId, 200, false)
    || !boundedString(item.accountId, 200, false)
    || (includesAccountName && !boundedString(item.accountName, 1_000, false))
    || !validWechatOriginalUrl(item.originalUrl)
    || !nullableBoundedString(item.title, 4_000)
    || !nullableBoundedString(item.summary, 8_000)
    || !nullableTimestamp(item.publishedAtMs)
    || !timestamp(item.discoveredAtMs)
    || !isOneOf(item.parseStatus, ["pending", "ready", "failed"])
    || !nullableBoundedString(item.parseError, 200)
    || !isOneOf(item.downloadState, ["notDownloaded", "downloaded"])
  ) invalid();
  return item as unknown as WechatArticleResource;
}

function decodeWechatRefresh(value: unknown): WechatRefreshResource {
  const root = exactRecord(value, [
    "accountTotal", "accountSucceeded", "accountFailed", "articleDiscovered", "results",
  ]);
  if (
    !root
    || !nonNegativeSafeInteger(root.accountTotal)
    || !nonNegativeSafeInteger(root.accountSucceeded)
    || !nonNegativeSafeInteger(root.accountFailed)
    || !nonNegativeSafeInteger(root.articleDiscovered)
    || !Array.isArray(root.results)
    || root.results.length > 10_000
  ) invalid();
  return {
    accountTotal: root.accountTotal,
    accountSucceeded: root.accountSucceeded,
    accountFailed: root.accountFailed,
    articleDiscovered: root.articleDiscovered,
    results: root.results.map((value) => {
      const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
      const item = exactRecord(value, [
        "accountId", "succeeded", "articleDiscovered", "errorCode",
        ...(includesFailure ? ["failure"] : []),
      ]);
      if (
        !item
        || !boundedString(item.accountId, 200, false)
        || typeof item.succeeded !== "boolean"
        || !nonNegativeSafeInteger(item.articleDiscovered)
        || !nullableBoundedString(item.errorCode, 200)
      ) invalid();
      const failure = decodeWechatFailure(item.failure, item.errorCode as string | null, null);
      return {
        ...(item as unknown as Omit<WechatRefreshResultResource, "failure">),
        ...(includesFailure || failure !== null ? { failure } : {}),
      };
    }),
  };
}

export function decodeWechatRefreshStatus(value: unknown): WechatRefreshStatusResource {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const root = exactRecord(value, [
    "status", "phase", "completed", "total", "summary", "errorCode",
    ...(includesFailure ? ["failure"] : []),
  ]);
  if (
    !root
    || !isOneOf(root.status, ["idle", "running", "completed", "partial", "offline", "failed"])
    || !(root.phase === null || isOneOf(root.phase, ["feeds", "metadata"]))
    || !nonNegativeSafeInteger(root.completed)
    || !nonNegativeSafeInteger(root.total)
    || root.completed > root.total
    || !nullableBoundedString(root.errorCode, 200)
  ) invalid();
  const summary = root.summary === null ? null : decodeWechatRefresh(root.summary);
  if (
    (root.status === "idle" && (
      root.phase !== null || root.completed !== 0 || root.total !== 0
      || summary !== null || root.errorCode !== null
    ))
    || (root.status === "running" && (summary !== null || root.errorCode !== null))
    || (["completed", "partial", "offline"].includes(root.status as string)
      && (summary === null || root.errorCode !== null))
    || (root.status === "failed" && (summary !== null || root.errorCode === null))
  ) invalid();
  const failure = decodeWechatFailure(root.failure, root.errorCode as string | null, null);
  return {
    status: root.status,
    phase: root.phase,
    completed: root.completed,
    total: root.total,
    summary,
    errorCode: root.errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
  } as WechatRefreshStatusResource;
}

function decodeWechatFailure(
  value: unknown,
  code: string | null,
  occurredAtMs: number | null,
): FailureSnapshot | null {
  try {
    return decodeFailureSnapshot(value, {
      code,
      message: "The WeChat article refresh failed.",
      action: "Review the error code and retry the refresh.",
      occurredAtMs,
    });
  } catch {
    return invalid();
  }
}

export function decodeWechatContent(value: unknown): WechatContentResource {
  const root = exactRecord(value, ["html"]);
  if (!root || !boundedString(root.html, 16 * 1024 * 1024, true)) invalid();
  return root as unknown as WechatContentResource;
}

export function decodeWechatSubscriptionQuota(
  value: unknown,
): WechatSubscriptionQuotaResource {
  const item = exactRecord(value, ["used", "limit"]);
  if (
    !item
    || !nonNegativeSafeInteger(item.used)
    || !nonNegativeSafeInteger(item.limit)
    || item.limit < 1
    || item.limit > 1_000
    || item.used > item.limit
  ) invalid();
  return item as unknown as WechatSubscriptionQuotaResource;
}

function decodeWechatHubSource(value: unknown): WechatHubSourceResource {
  const item = exactRecord(value, ["sourceId", "displayName", "state"]);
  if (
    !item
    || !publicHubId(item.sourceId, "wxs_")
    || !boundedString(item.displayName, 200, false)
    || !isOneOf(item.state, ["provisioning", "active", "dormant", "failed", "quarantined"])
  ) invalid();
  return item as unknown as WechatHubSourceResource;
}

export function decodeWechatHubMembershipList(
  value: unknown,
): WechatHubMembershipListResource {
  const root = exactRecord(value, ["data", "quota"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 100) invalid();
  return {
    data: root.data.map((value) => {
      const item = exactRecord(value, ["source", "origin", "createdAtMs"]);
      if (
        !item
        || !isOneOf(item.origin, ["preset", "userLink"])
        || !timestamp(item.createdAtMs)
      ) invalid();
      return {
        source: decodeWechatHubSource(item.source),
        origin: item.origin,
        createdAtMs: item.createdAtMs,
      } as WechatHubMembershipResource;
    }),
    quota: decodeWechatSubscriptionQuota(root.quota),
  };
}

function decodeWechatHubError(value: unknown): WechatHubErrorResource {
  const item = exactRecord(value, ["code", "message", "retryable"]);
  if (
    !item
    || !isOneOf(item.code, [
      "wechat_subscription_quota_exceeded",
      "idempotency_conflict",
      "invalid_wechat_article_link",
      "queue_paused",
      "device_unavailable",
      "source_identity_conflict",
      "rate_limited",
    ])
    || !boundedString(item.message, 500, false)
    || typeof item.retryable !== "boolean"
  ) invalid();
  return item as unknown as WechatHubErrorResource;
}

export function decodeWechatSubscriptionOperation(
  value: unknown,
): WechatSubscriptionOperationResource {
  const item = exactRecord(value, [
    "operationId", "state", "source", "quota", "message", "retryAfterSeconds",
    "error", "createdAtMs", "updatedAtMs",
  ]);
  if (
    !item
    || !publicHubId(item.operationId, "wsi_")
    || !isOneOf(item.state, ["queued", "resolving", "following", "active", "failed", "cancelled"])
    || !boundedString(item.message, 200, false)
    || !(item.retryAfterSeconds === null || (
      nonNegativeSafeInteger(item.retryAfterSeconds)
      && item.retryAfterSeconds >= 1
      && item.retryAfterSeconds <= 300
    ))
    || !timestamp(item.createdAtMs)
    || !timestamp(item.updatedAtMs)
    || item.updatedAtMs < item.createdAtMs
  ) invalid();
  const source = item.source === null ? null : decodeWechatHubSource(item.source);
  const error = item.error === null ? null : decodeWechatHubError(item.error);
  const state = item.state as WechatSubscriptionOperationState;
  const validShape = state === "active"
    ? source !== null && error === null && item.retryAfterSeconds === null
    : state === "following"
      ? source !== null && error === null && item.retryAfterSeconds !== null
      : state === "failed"
        ? source === null && error !== null && item.retryAfterSeconds === null
        : state === "queued" || state === "resolving"
          ? source === null && error === null && item.retryAfterSeconds !== null
          : source === null && error === null && item.retryAfterSeconds === null;
  if (!validShape) invalid();
  return {
    ...(item as unknown as Omit<WechatSubscriptionOperationResource, "source" | "quota" | "error">),
    source,
    quota: decodeWechatSubscriptionQuota(item.quota),
    error,
  };
}

export function decodeWechatSubscriptionOperationList(
  value: unknown,
): WechatSubscriptionOperationListResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 100) invalid();
  return { data: root.data.map(decodeWechatSubscriptionOperation) };
}

export function decodeWechatSubscriptionNotification(
  value: unknown,
): WechatSubscriptionNotificationResource {
  const item = exactRecord(value, [
    "notificationId", "operationId", "eventType", "title", "message", "source",
    "error", "createdAtMs", "seenAtMs",
  ]);
  if (
    !item
    || !publicHubId(item.notificationId, "wxn_")
    || !publicHubId(item.operationId, "wsi_")
    || !isOneOf(item.eventType, ["subscription_succeeded", "subscription_failed"])
    || !boundedString(item.title, 100, false)
    || !boundedString(item.message, 500, false)
    || !timestamp(item.createdAtMs)
    || !(item.seenAtMs === null || (
      timestamp(item.seenAtMs) && item.seenAtMs >= item.createdAtMs
    ))
  ) invalid();
  const source = item.source === null ? null : decodeWechatHubSource(item.source);
  const error = item.error === null ? null : decodeWechatHubError(item.error);
  if (
    (item.eventType === "subscription_succeeded" && (source === null || error !== null))
    || (item.eventType === "subscription_failed" && (source !== null || error === null))
  ) invalid();
  return {
    ...(item as unknown as Omit<WechatSubscriptionNotificationResource, "source" | "error">),
    source,
    error,
  };
}

export function decodeWechatSubscriptionNotificationList(
  value: unknown,
): WechatSubscriptionNotificationListResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 100) invalid();
  return { data: root.data.map(decodeWechatSubscriptionNotification) };
}

export function decodeWechatSubscriptionNotificationSeen(
  value: unknown,
): WechatSubscriptionNotificationSeenResource {
  const item = exactRecord(value, ["notificationId", "seenAtMs"]);
  if (!item || !publicHubId(item.notificationId, "wxn_") || !timestamp(item.seenAtMs)) invalid();
  return item as unknown as WechatSubscriptionNotificationSeenResource;
}

export function decodeWechatSubscriptionToastReceipt(
  value: unknown,
): WechatSubscriptionToastReceiptResource {
  const item = exactRecord(value, ["notificationId", "claimed"]);
  if (!item || !publicHubId(item.notificationId, "wxn_") || typeof item.claimed !== "boolean") {
    invalid();
  }
  return item as unknown as WechatSubscriptionToastReceiptResource;
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => key in value)) return null;
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number, allowEmpty: boolean): value is string {
  return typeof value === "string"
    && value.length <= maximum
    && (allowEmpty || value.length > 0)
    && !value.includes("\0");
}

function nullableBoundedString(value: unknown, maximum: number): value is string | null {
  return value === null || boundedString(value, maximum, true);
}

function validWechatOriginalUrl(value: unknown): value is string {
  if (!boundedString(value, 8_192, false)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === "mp.weixin.qq.com"
      && url.username === ""
      && url.password === ""
      && (url.pathname === "/s" || url.pathname.startsWith("/s/"));
  } catch {
    return false;
  }
}

export function validWechatArticleLink(value: string): boolean {
  return validWechatOriginalUrl(value.trim());
}

function publicHubId(value: unknown, prefix: string): value is string {
  if (typeof value !== "string" || !value.startsWith(prefix)) return false;
  const suffix = value.slice(prefix.length);
  return suffix.length >= 16
    && suffix.length <= 64
    && /^[A-Za-z0-9_-]+$/u.test(suffix);
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return timestamp(value);
}

/// An identifier minted by the WeChat hub, carried through unread.
///
/// Counts and offsets are ours and cannot be negative; this is not. The hub numbers its own
/// categories and uses `-1` for 用户新增, so requiring a non-negative value here rejected the whole
/// catalog — and because the tab loads catalog, articles and refresh status in one `Promise.all`,
/// a single rejected record emptied the entire page behind a "check your network" banner.
function serverIdentifier(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function nullableTimestamp(value: unknown): value is number | null {
  return value === null || timestamp(value);
}

function isOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === "string" && allowed.includes(value as T);
}

function invalid(): never {
  throw new WechatContractError();
}
