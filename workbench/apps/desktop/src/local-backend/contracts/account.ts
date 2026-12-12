// Boundary: account contracts for authenticated Cata Local Backend resources.

import type { ReasoningEffort, SkillReference } from "./conversation";

export interface AccountUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

export interface AccountSnapshot {
  authenticated: boolean;
  access: "signedOut" | "inviteRequired" | "active" | "expired" | "revoked" | "switching";
  accountEpoch?: number;
  authoritySource?: AccountAuthoritySource;
  accountId?: string;
  user?: AccountUser;
  capabilities: string[];
  legacyHistoryRecovered?: true;
}

export type AccountAuthoritySource = "live" | "lastKnownGood";

export function accountAuthorityIdentity(account: AccountSnapshot): string {
  return [
    account.accountEpoch ?? 0,
    account.authoritySource ?? "fixture",
    account.authenticated,
    account.access,
    account.accountId ?? account.user?.id ?? "",
  ].join(":");
}

export function decodeAccountSnapshot(value: unknown): AccountSnapshot {
  if (!isRecord(value)) throw new Error("invalid account snapshot");
  const authenticated = value.authenticated;
  const access = value.access;
  const accountEpoch = value.accountEpoch;
  const authoritySource = value.authoritySource;
  const capabilities = value.capabilities;
  const legacyHistoryRecovered = value.legacyHistoryRecovered;
  if (
    typeof authenticated !== "boolean"
    || !isAccountAccess(access)
    || !Number.isSafeInteger(accountEpoch)
    || (accountEpoch as number) < 0
    || !isAuthoritySource(authoritySource)
    || !Array.isArray(capabilities)
    || !capabilities.every((capability) => typeof capability === "string")
    || (legacyHistoryRecovered !== undefined && legacyHistoryRecovered !== true)
    || (access === "active" && !authenticated)
    || (access === "inviteRequired" && !authenticated)
    || (["signedOut", "expired", "revoked", "switching"].includes(access) && authenticated)
  ) {
    throw new Error("invalid account snapshot");
  }
  const accountId = optionalNonEmptyString(value.accountId);
  const user = value.user === undefined ? undefined : decodeAccountUser(value.user);
  if (
    (value.accountId !== undefined && accountId === undefined)
    || (value.user !== undefined && user === undefined)
    || (accountId !== undefined && user !== undefined && accountId !== user.id)
  ) {
    throw new Error("invalid account snapshot");
  }
  return {
    authenticated,
    access,
    accountEpoch: accountEpoch as number,
    authoritySource,
    ...(accountId === undefined ? {} : { accountId }),
    ...(user === undefined ? {} : { user }),
    capabilities: [...capabilities] as string[],
    ...(legacyHistoryRecovered === true ? { legacyHistoryRecovered } : {}),
  };
}

function decodeAccountUser(value: unknown): AccountUser | undefined {
  if (!isRecord(value)) return undefined;
  const id = optionalNonEmptyString(value.id);
  if (
    id === undefined
    || typeof value.email !== "string"
    || typeof value.name !== "string"
    || typeof value.role !== "string"
  ) {
    return undefined;
  }
  return { id, email: value.email, name: value.name, role: value.role };
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isAccountAccess(value: unknown): value is AccountSnapshot["access"] {
  return value === "signedOut"
    || value === "inviteRequired"
    || value === "active"
    || value === "expired"
    || value === "revoked"
    || value === "switching";
}

function isAuthoritySource(value: unknown): value is AccountAuthoritySource {
  return value === "live" || value === "lastKnownGood";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AccountLoginRequest {
  email: string;
  password: string;
}

export type AccountLoginV2Request = AccountLoginRequest;

export interface AccountRegisterStartRequest extends AccountLoginRequest {
  name: string;
}

export interface AccountRegisterVerifyRequest {
  email: string;
  otp: string;
}

export interface AccountPasswordResetStartRequest {
  email: string;
}

export interface AccountPasswordResetCompleteRequest extends AccountLoginRequest {
  otp: string;
}

export interface AccountRegisterRequest extends AccountLoginRequest {
  name: string;
  inviteCode: string;
}

export interface AccountRedeemRequest {
  inviteCode: string;
}

export type CapabilityKind = "skill" | "internalSkill";

export interface CapabilityResource {
  id: string;
  version: string;
  kind: CapabilityKind;
}

export interface CapabilityListResource {
  data: CapabilityResource[];
}

export type CredentialStatus =
  | "missing"
  | "verified"
  | "unverified"
  | "managed"
  | "environmentOverride";

export type CredentialGroup = "modelProviders" | "searchServices";

export interface ModelResource {
  id: string;
  displayName: string;
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  /** Owned by a feature (PPT Pro); billable and in the catalog, but never offered
   * in the ordinary model picker. */
  reserved: boolean;
}

export interface ModelProviderResource {
  id: string;
  displayName: string;
  selectable: boolean;
  credentialStatus: CredentialStatus;
  models: ModelResource[];
}

export interface SearchServiceResource {
  id: string;
  displayName: string;
  credentialStatus: CredentialStatus;
}

export interface ProviderCatalogResource {
  defaultModel: string;
  modelProviders: ModelProviderResource[];
  searchServices: SearchServiceResource[];
}

export interface CredentialEntryResource {
  providerId: string;
  displayName: string;
  group: CredentialGroup;
  environmentVariable: string;
  status: CredentialStatus;
  baseUrl?: string | null;
  defaultBaseUrl?: string | null;
}

export interface CredentialListResource {
  data: CredentialEntryResource[];
}

export type CredentialMutationResource =
  | { status: "verified" }
  | { status: "savedUnverified"; warning: string };

export interface CredentialDeleteResource {
  deleted: boolean;
}

export interface RateLimitWindowResource {
  usedPercent: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

export type RateLimitStatusResource =
  | {
      status: "available";
      primary: RateLimitWindowResource | null;
      secondary: RateLimitWindowResource | null;
    }
  | { status: "unavailable" };

export interface TokenUsageDailyBucketResource {
  startDate: string;
  tokens: number;
}

export type TokenUsageStatusResource =
  | {
      status: "available";
      lifetimeTokens?: number;
      dailyUsageBuckets?: TokenUsageDailyBucketResource[];
    }
  | { status: "unavailable" };

export type PointsUsageStatusResource =
  | {
      status: "available";
      remainingPoints: number;
      grantedPoints: number;
      resetsAt: number | null;
    }
  | { status: "unavailable" };

export interface AccountUsageResource {
  rateLimits: RateLimitStatusResource;
  tokenUsage: TokenUsageStatusResource;
  points: PointsUsageStatusResource;
}

export function decodeAccountUsageResource(value: unknown): AccountUsageResource {
  if (!isRecord(value)) throw new Error("invalid account usage");
  return {
    rateLimits: decodeRateLimits(value.rateLimits),
    tokenUsage: decodeTokenUsage(value.tokenUsage),
    points: decodePointsUsage(value.points),
  };
}

function decodeRateLimits(value: unknown): RateLimitStatusResource {
  if (!isRecord(value)) throw new Error("invalid account usage");
  if (value.status === "unavailable") return { status: "unavailable" };
  if (value.status !== "available") throw new Error("invalid account usage");
  return {
    status: "available",
    primary: decodeRateLimitWindow(value.primary),
    secondary: decodeRateLimitWindow(value.secondary),
  };
}

function decodeRateLimitWindow(value: unknown): RateLimitWindowResource | null {
  if (value === null) return null;
  if (!isRecord(value) || !finiteNumber(value.usedPercent)) {
    throw new Error("invalid account usage");
  }
  if (value.windowDurationMins !== undefined && !safeInteger(value.windowDurationMins)) {
    throw new Error("invalid account usage");
  }
  if (value.resetsAt !== undefined && !safeInteger(value.resetsAt)) {
    throw new Error("invalid account usage");
  }
  return {
    usedPercent: value.usedPercent,
    ...(value.windowDurationMins === undefined
      ? {}
      : { windowDurationMins: value.windowDurationMins }),
    ...(value.resetsAt === undefined ? {} : { resetsAt: value.resetsAt }),
  };
}

function decodeTokenUsage(value: unknown): TokenUsageStatusResource {
  if (!isRecord(value)) throw new Error("invalid account usage");
  if (value.status === "unavailable") return { status: "unavailable" };
  if (value.status !== "available") throw new Error("invalid account usage");
  if (value.lifetimeTokens !== undefined && !safeInteger(value.lifetimeTokens)) {
    throw new Error("invalid account usage");
  }
  if (value.dailyUsageBuckets !== undefined && !Array.isArray(value.dailyUsageBuckets)) {
    throw new Error("invalid account usage");
  }
  const dailyUsageBuckets = value.dailyUsageBuckets?.map((bucket) => {
    if (!isRecord(bucket)
      || typeof bucket.startDate !== "string"
      || !safeInteger(bucket.tokens)) {
      throw new Error("invalid account usage");
    }
    return { startDate: bucket.startDate, tokens: bucket.tokens };
  });
  return {
    status: "available",
    ...(value.lifetimeTokens === undefined
      ? {}
      : { lifetimeTokens: value.lifetimeTokens }),
    ...(dailyUsageBuckets === undefined ? {} : { dailyUsageBuckets }),
  };
}

function decodePointsUsage(value: unknown): PointsUsageStatusResource {
  if (!isRecord(value) || value.status === "unavailable") {
    return { status: "unavailable" };
  }
  if (value.status !== "available"
    || !finiteNonNegative(value.remainingPoints)
    || !finiteNonNegative(value.grantedPoints)
    || !Object.hasOwn(value, "resetsAt")
    || (value.resetsAt !== null && (!safeInteger(value.resetsAt) || value.resetsAt < 0))) {
    return { status: "unavailable" };
  }
  return {
    status: "available",
    remainingPoints: value.remainingPoints,
    grantedPoints: value.grantedPoints,
    resetsAt: value.resetsAt,
  };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function finiteNonNegative(value: unknown): value is number {
  return finiteNumber(value) && value >= 0;
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export interface CapabilityPrewarmResource {
  ready: SkillReference[];
}
