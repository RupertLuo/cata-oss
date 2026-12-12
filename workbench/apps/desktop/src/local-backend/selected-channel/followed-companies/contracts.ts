import { decodeFailureSnapshot, type FailureSnapshot } from "../../app-failure";

export const COMPANY_MODULES = [
  "overview",
  "registration",
  "riskOverview",
  "actualController",
  "peerAnalysis",
  "shareholders",
  "keyPersonnel",
  "outwardInvestments",
  "controlledCompanies",
  "changeRecords",
  "branches",
] as const;

export type CompanyModule = typeof COMPANY_MODULES[number];
export type ModuleResultKind = "ready" | "empty" | "unavailable" | "failed";
export type ModuleRunState =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";
export type CompanyUpdateStatusKind =
  | "idle"
  | "running"
  | "waitingForUser"
  | "succeeded"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";
export type QccLoginStatusKind =
  | "loggedIn"
  | "loggedOut"
  | "captcha"
  | "rateLimited"
  | "unknown";

export interface FollowedCompaniesOverviewResource {
  followedCompanyCount: number;
  latestRunEventCount: number;
  attentionEventCount: number;
  needsAttentionCompanyCount: number;
  lastUpdateAtMs: number | null;
}

export interface CompanyResource {
  unifiedSocialCreditCode: string;
  name: string;
  status: string | null;
  followed: boolean;
  followedAtMs: number;
  unfollowedAtMs: number | null;
  updatedAtMs: number;
}

export interface CompanyPageResource {
  data: CompanyResource[];
  nextOffset: number | null;
  total: number;
}

export interface StructuredFieldResource {
  key: string;
  label: string;
  value: string;
}

export interface ModuleRowResource {
  rowId: string;
  fields: StructuredFieldResource[];
}

export interface ModuleRowPageResource {
  data: ModuleRowResource[];
  nextOffset: number | null;
  total: number;
}

export interface CompanyModuleDetailResource {
  module: CompanyModule;
  resultKind: ModuleResultKind | null;
  lastSuccessAtMs: number | null;
  latestRunState: ModuleRunState | null;
  latestRunResultKind: ModuleResultKind | null;
  latestRunFinishedAtMs: number | null;
  latestRunErrorCode: string | null;
  latestRunFailure?: FailureSnapshot | null;
  directRows: ModuleRowResource[];
}

export interface CompanyDetailResource {
  company: CompanyResource;
  latestUpdateState: CompanyUpdateStatusKind | null;
  latestUpdateErrorCode: string | null;
  latestUpdateFailure?: FailureSnapshot | null;
  modules: CompanyModuleDetailResource[];
}

export type CompanyEventSeverity = "normal" | "attention";
export type CompanyChangeKind = "added" | "removed" | "changed" | "decreased";
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface CompanyEventResource {
  eventId: string;
  runId: string;
  unifiedSocialCreditCode: string;
  module: CompanyModule;
  severity: CompanyEventSeverity;
  changeKind: CompanyChangeKind;
  rowId: string | null;
  fieldKey: string;
  fieldLabel: string;
  before: JsonValue;
  after: JsonValue;
  discoveredAtMs: number;
}

// The API returns atomic events. The renderer groups them only at presentation time.
export type CompanyEventGroupResource = CompanyEventResource;

export interface CompanyEventPageResource {
  data: CompanyEventResource[];
  nextOffset: number | null;
  total: number;
}

export interface QccLoginStatusResource {
  status: QccLoginStatusKind;
}

export interface CompanySearchCandidateResource {
  candidateId: string;
  name: string;
  unifiedSocialCreditCode: string | null;
  status: string;
  legalRepresentative: string;
  region: string;
  registeredCapital: string;
  establishedOn: string;
}

export interface CompanySearchGroupResource {
  queryId: string;
  originalQuery: string;
  candidates: CompanySearchCandidateResource[];
}

export interface CompanySearchResource {
  searchSessionId: string;
  groups: CompanySearchGroupResource[];
}

export interface CompanyUpdateStatusResource {
  status: CompanyUpdateStatusKind;
  runId: string | null;
  totalCompanies: number;
  completedCompanies: number;
  currentCompanyName: string | null;
  currentModule: CompanyModule | null;
  stopRequested: boolean;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
  startedAtMs: number | null;
  finishedAtMs: number | null;
}

export interface CompanyListQuery {
  followed?: boolean;
  offset?: number;
  limit?: number;
}

export interface CompanyEventQuery {
  creditCode?: string;
  module?: CompanyModule;
  offset?: number;
  limit?: number;
}

export interface FollowCompaniesRequest {
  searchSessionId: string;
  selections: Array<{ queryId: string; candidateId: string }>;
}

export function decodeFollowedCompaniesOverviewResource(
  value: unknown,
): FollowedCompaniesOverviewResource {
  const item = exact(value, [
    "followedCompanyCount", "latestRunEventCount", "attentionEventCount",
    "needsAttentionCompanyCount", "lastUpdateAtMs",
  ]);
  return {
    followedCompanyCount: count(item.followedCompanyCount),
    latestRunEventCount: count(item.latestRunEventCount),
    attentionEventCount: count(item.attentionEventCount),
    needsAttentionCompanyCount: count(item.needsAttentionCompanyCount),
    lastUpdateAtMs: nullableTimestamp(item.lastUpdateAtMs),
  };
}

export function decodeCompanyResource(value: unknown): CompanyResource {
  const item = exact(value, [
    "unifiedSocialCreditCode", "name", "status", "followed", "followedAtMs",
    "unfollowedAtMs", "updatedAtMs",
  ]);
  return {
    unifiedSocialCreditCode: creditCode(item.unifiedSocialCreditCode),
    name: string(item.name),
    status: nullableString(item.status),
    followed: boolean(item.followed),
    followedAtMs: timestamp(item.followedAtMs),
    unfollowedAtMs: nullableTimestamp(item.unfollowedAtMs),
    updatedAtMs: timestamp(item.updatedAtMs),
  };
}

export function decodeCompanyPageResource(value: unknown): CompanyPageResource {
  const item = exact(value, ["data", "nextOffset", "total"]);
  return page(item, decodeCompanyResource);
}

export function decodeModuleRowPageResource(value: unknown): ModuleRowPageResource {
  const item = exact(value, ["data", "nextOffset", "total"]);
  return page(item, decodeModuleRowResource);
}

export function decodeCompanyDetailResource(value: unknown): CompanyDetailResource {
  const includesFailure = record(value) && Object.hasOwn(value, "latestUpdateFailure");
  const item = exact(value, [
    "company", "latestUpdateState", "latestUpdateErrorCode",
    ...(includesFailure ? ["latestUpdateFailure"] : []), "modules",
  ]);
  const modules = array(item.modules).map(decodeCompanyModuleDetailResource);
  if (
    modules.length !== COMPANY_MODULES.length
    || modules.some((module, index) => module.module !== COMPANY_MODULES[index])
  ) invalid();
  return {
    company: decodeCompanyResource(item.company),
    latestUpdateState: nullableEnum(item.latestUpdateState, UPDATE_STATUSES),
    latestUpdateErrorCode: nullableString(item.latestUpdateErrorCode),
    latestUpdateFailure: decodeFollowedFailure(
      item.latestUpdateFailure,
      nullableString(item.latestUpdateErrorCode),
      null,
    ),
    modules,
  };
}

export function decodeCompanyEventPageResource(value: unknown): CompanyEventPageResource {
  const item = exact(value, ["data", "nextOffset", "total"]);
  return page(item, decodeCompanyEventResource);
}

export function decodeQccLoginStatusResource(value: unknown): QccLoginStatusResource {
  const item = exact(value, ["status"]);
  return { status: enumValue(item.status, QCC_STATUSES) };
}

export function decodeCompanySearchResource(value: unknown): CompanySearchResource {
  const item = exact(value, ["searchSessionId", "groups"]);
  return {
    searchSessionId: string(item.searchSessionId),
    groups: array(item.groups).map((value) => {
      const group = exact(value, ["queryId", "originalQuery", "candidates"]);
      return {
        queryId: string(group.queryId),
        originalQuery: string(group.originalQuery),
        candidates: array(group.candidates).map(decodeCompanySearchCandidateResource),
      };
    }),
  };
}

export function decodeCompanyUpdateStatusResource(value: unknown): CompanyUpdateStatusResource {
  const includesFailure = record(value) && Object.hasOwn(value, "failure");
  const item = exact(value, [
    "status", "runId", "totalCompanies", "completedCompanies", "currentCompanyName",
    "currentModule", "stopRequested", "errorCode", ...(includesFailure ? ["failure"] : []),
    "startedAtMs", "finishedAtMs",
  ]);
  const totalCompanies = count(item.totalCompanies);
  const completedCompanies = count(item.completedCompanies);
  const status = enumValue(item.status, UPDATE_STATUSES);
  const runId = nullableString(item.runId);
  const currentCompanyName = nullableString(item.currentCompanyName);
  const currentModule = nullableEnum(item.currentModule, COMPANY_MODULES);
  const stopRequested = boolean(item.stopRequested);
  const errorCode = nullableString(item.errorCode);
  const startedAtMs = nullableTimestamp(item.startedAtMs);
  const finishedAtMs = nullableTimestamp(item.finishedAtMs);
  const failure = decodeFollowedFailure(
    item.failure,
    errorCode,
    finishedAtMs ?? startedAtMs,
  );
  if (completedCompanies > totalCompanies) invalid();
  if (status === "idle") {
    if (
      runId !== null || totalCompanies !== 0 || completedCompanies !== 0
      || currentCompanyName !== null || currentModule !== null || stopRequested
      || errorCode !== null || startedAtMs !== null || finishedAtMs !== null
    ) invalid();
  } else if (status === "running") {
    if (runId === null || startedAtMs === null || finishedAtMs !== null || errorCode !== null) {
      invalid();
    }
  } else if (status === "waitingForUser") {
    if (
      runId === null || startedAtMs === null || finishedAtMs !== null || errorCode === null
      || currentCompanyName === null || currentModule === null
    ) invalid();
  } else if (
    runId === null || startedAtMs === null || finishedAtMs === null
    || finishedAtMs < startedAtMs || currentCompanyName !== null || currentModule !== null
    || (status === "succeeded" && (
      errorCode !== null || completedCompanies !== totalCompanies
    ))
  ) {
    invalid();
  }
  return {
    status,
    runId,
    totalCompanies,
    completedCompanies,
    currentCompanyName,
    currentModule,
    stopRequested,
    errorCode,
    failure,
    startedAtMs,
    finishedAtMs,
  };
}

function decodeCompanyModuleDetailResource(value: unknown): CompanyModuleDetailResource {
  const includesFailure = record(value) && Object.hasOwn(value, "latestRunFailure");
  const item = exact(value, [
    "module", "resultKind", "lastSuccessAtMs", "latestRunState", "latestRunResultKind",
    "latestRunFinishedAtMs", "latestRunErrorCode",
    ...(includesFailure ? ["latestRunFailure"] : []), "directRows",
  ]);
  return {
    module: enumValue(item.module, COMPANY_MODULES),
    resultKind: nullableEnum(item.resultKind, MODULE_RESULTS),
    lastSuccessAtMs: nullableTimestamp(item.lastSuccessAtMs),
    latestRunState: nullableEnum(item.latestRunState, MODULE_RUN_STATES),
    latestRunResultKind: nullableEnum(item.latestRunResultKind, MODULE_RESULTS),
    latestRunFinishedAtMs: nullableTimestamp(item.latestRunFinishedAtMs),
    latestRunErrorCode: nullableString(item.latestRunErrorCode),
    latestRunFailure: decodeFollowedFailure(
      item.latestRunFailure,
      nullableString(item.latestRunErrorCode),
      nullableTimestamp(item.latestRunFinishedAtMs),
    ),
    directRows: array(item.directRows).map(decodeModuleRowResource),
  };
}

function decodeFollowedFailure(
  value: unknown,
  code: string | null,
  occurredAtMs: number | null,
): FailureSnapshot | null {
  try {
    return decodeFailureSnapshot(value, {
      code,
      message: "The followed-company update failed.",
      action: "Review the error code and retry the update.",
      occurredAtMs,
    });
  } catch {
    return invalid();
  }
}

function decodeModuleRowResource(value: unknown): ModuleRowResource {
  const item = exact(value, ["rowId", "fields"]);
  return {
    rowId: string(item.rowId),
    fields: array(item.fields).map((value) => {
      const field = exact(value, ["key", "label", "value"]);
      return { key: string(field.key), label: string(field.label), value: string(field.value) };
    }),
  };
}

function decodeCompanyEventResource(value: unknown): CompanyEventResource {
  const item = exact(value, [
    "eventId", "runId", "unifiedSocialCreditCode", "module", "severity", "changeKind",
    "rowId", "fieldKey", "fieldLabel", "before", "after", "discoveredAtMs",
  ]);
  return {
    eventId: string(item.eventId),
    runId: string(item.runId),
    unifiedSocialCreditCode: creditCode(item.unifiedSocialCreditCode),
    module: enumValue(item.module, COMPANY_MODULES),
    severity: enumValue(item.severity, EVENT_SEVERITIES),
    changeKind: enumValue(item.changeKind, CHANGE_KINDS),
    rowId: nullableString(item.rowId),
    fieldKey: string(item.fieldKey),
    fieldLabel: string(item.fieldLabel),
    before: jsonValue(item.before),
    after: jsonValue(item.after),
    discoveredAtMs: timestamp(item.discoveredAtMs),
  };
}

function decodeCompanySearchCandidateResource(value: unknown): CompanySearchCandidateResource {
  const item = exact(value, [
    "candidateId", "name", "unifiedSocialCreditCode", "status", "legalRepresentative",
    "region", "registeredCapital", "establishedOn",
  ]);
  return {
    candidateId: string(item.candidateId),
    name: string(item.name),
    unifiedSocialCreditCode: nullableCreditCode(item.unifiedSocialCreditCode),
    status: string(item.status),
    legalRepresentative: string(item.legalRepresentative),
    region: string(item.region),
    registeredCapital: string(item.registeredCapital),
    establishedOn: string(item.establishedOn),
  };
}

const MODULE_RESULTS = ["ready", "empty", "unavailable", "failed"] as const;
const MODULE_RUN_STATES = [
  "pending", "running", "succeeded", "failed", "cancelled", "interrupted",
] as const;
const UPDATE_STATUSES = [
  "idle", "running", "waitingForUser", "succeeded", "partial", "failed", "cancelled",
  "interrupted",
] as const;
const QCC_STATUSES = ["loggedIn", "loggedOut", "captcha", "rateLimited", "unknown"] as const;
const EVENT_SEVERITIES = ["normal", "attention"] as const;
const CHANGE_KINDS = ["added", "removed", "changed", "decreased"] as const;

function page<T>(
  item: Record<string, unknown>,
  decode: (value: unknown) => T,
): { data: T[]; nextOffset: number | null; total: number } {
  const data = array(item.data).map(decode);
  const total = count(item.total);
  const nextOffset = item.nextOffset === null ? null : count(item.nextOffset);
  if (data.length > total || (nextOffset !== null && nextOffset > total)) invalid();
  return { data, nextOffset, total };
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!record(value)) invalid();
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    invalid();
  }
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid();
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string") invalid();
  return value;
}

function nullableString(value: unknown): string | null {
  return value === null ? null : string(value);
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalid();
  return value;
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
  return value as number;
}

function timestamp(value: unknown): number {
  return count(value);
}

function nullableTimestamp(value: unknown): number | null {
  return value === null ? null : timestamp(value);
}

function enumValue<const T extends readonly string[]>(value: unknown, variants: T): T[number] {
  if (typeof value !== "string" || !variants.includes(value)) invalid();
  return value as T[number];
}

function nullableEnum<const T extends readonly string[]>(
  value: unknown,
  variants: T,
): T[number] | null {
  return value === null ? null : enumValue(value, variants);
}

function creditCode(value: unknown): string {
  const code = string(value);
  if (code.length !== 18 || !/^[0-9ABCDEFGHJKLMNPQRTUWXY]+$/.test(code)) invalid();
  return code;
}

function nullableCreditCode(value: unknown): string | null {
  return value === null ? null : creditCode(value);
}

function jsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      invalid();
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(jsonValue);
  if (record(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]));
  }
  invalid();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new TypeError("Invalid followed companies response contract.");
}
