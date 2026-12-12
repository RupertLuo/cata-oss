export interface BrokerReportResource {
  id: string;
  title: string;
  reportDate: string | null;
  institution: string | null;
  author: string | null;
  reportType: string | null;
  tsCode: string | null;
  securityName: string | null;
  industryName: string | null;
  sizeBytes: number;
  contentVersion: string;
  readAtMs: number | null;
  lastReadAtMs: number | null;
  downloadState: "notDownloaded" | "current" | "outdated";
}

export interface BrokerReportPageResource {
  data: BrokerReportResource[];
  nextCursor: string | null;
  source: "cloud" | "localHistory";
}

export interface BrokerReportRefreshResource {
  acquired: number;
  nextCursor: string | null;
  source: "cloud" | "localHistory";
}

export interface BrokerReportPdfSource {
  url: string;
  httpHeaders: Record<string, string>;
  /** Stable per-report identity for effect deps (url is empty under the stdio transport). */
  id?: string;
  /** stdio transport: authenticated Local API byte ranges, with an exclusive end. */
  loadRange?: (
    begin: number,
    end: number,
    signal: AbortSignal,
  ) => Promise<BrokerReportPdfRange>;
}

export interface BrokerReportPdfRange {
  begin: number;
  data: Uint8Array;
  total: number;
}

export function decodeBrokerReportResource(value: unknown): BrokerReportResource {
  const report = exactRecord(value, [
    "id",
    "title",
    "reportDate",
    "institution",
    "author",
    "reportType",
    "tsCode",
    "securityName",
    "industryName",
    "sizeBytes",
    "contentVersion",
    "readAtMs",
    "lastReadAtMs",
    "downloadState",
  ]);
  const id = publicIdentity(report.id, "rh_");
  const contentVersion = publicIdentity(report.contentVersion, "cv_");
  const readAtMs = report.readAtMs === null
    ? null
    : positiveSafeInteger(report.readAtMs);
  const lastReadAtMs = report.lastReadAtMs === null
    ? null
    : positiveSafeInteger(report.lastReadAtMs);
  if (
    !Number.isSafeInteger(report.sizeBytes)
    || Number(report.sizeBytes) <= 0
    || !["notDownloaded", "current", "outdated"].includes(String(report.downloadState))
    || (readAtMs === null) !== (lastReadAtMs === null)
  ) {
    throw new BrokerReportContractError();
  }
  return {
    id,
    title: boundedString(report.title, 2_000, false),
    reportDate: nullableString(report.reportDate, 64),
    institution: nullableString(report.institution, 1_000),
    author: nullableString(report.author, 2_000),
    reportType: nullableString(report.reportType, 1_000),
    tsCode: nullableString(report.tsCode, 128),
    securityName: nullableString(report.securityName, 1_000),
    industryName: nullableString(report.industryName, 1_000),
    sizeBytes: Number(report.sizeBytes),
    contentVersion,
    readAtMs,
    lastReadAtMs,
    downloadState: report.downloadState as BrokerReportResource["downloadState"],
  };
}

export function decodeBrokerReportPageResource(value: unknown): BrokerReportPageResource {
  const page = exactRecord(value, ["data", "nextCursor", "source"]);
  if (
    !Array.isArray(page.data)
    || page.data.length > 50
    || (page.source !== "cloud" && page.source !== "localHistory")
  ) {
    throw new BrokerReportContractError();
  }
  const nextCursor = page.nextCursor === null
    ? null
    : boundedString(page.nextCursor, 4_096, false);
  return {
    data: page.data.map(decodeBrokerReportResource),
    nextCursor,
    source: page.source,
  };
}

export function decodeBrokerReportRefreshResource(value: unknown): BrokerReportRefreshResource {
  const resource = exactRecord(value, ["acquired", "nextCursor", "source"]);
  if (
    !Number.isSafeInteger(resource.acquired)
    || Number(resource.acquired) < 0
    || (resource.source !== "cloud" && resource.source !== "localHistory")
  ) {
    throw new BrokerReportContractError();
  }
  const nextCursor = resource.nextCursor === null
    ? null
    : boundedString(resource.nextCursor, 4_096, false);
  return {
    acquired: Number(resource.acquired),
    nextCursor,
    source: resource.source,
  };
}

export class BrokerReportContractError extends Error {
  constructor() {
    super("broker_report_contract_invalid");
    this.name = "BrokerReportContractError";
  }
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BrokerReportContractError();
  }
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record);
  if (actual.length !== keys.length || !keys.every((key) => key in record)) {
    throw new BrokerReportContractError();
  }
  return record;
}

function boundedString(value: unknown, maximum: number, allowEmpty = true): string {
  if (
    typeof value !== "string"
    || value.length > maximum
    || (!allowEmpty && value.trim().length === 0)
    || /[\u0000]/u.test(value)
  ) {
    throw new BrokerReportContractError();
  }
  return value;
}

function nullableString(value: unknown, maximum: number): string | null {
  return value === null ? null : boundedString(value, maximum, false);
}

function positiveSafeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new BrokerReportContractError();
  }
  return Number(value);
}

function publicIdentity(value: unknown, prefix: "rh_" | "cv_"): string {
  const identity = boundedString(value, prefix.length + 64, false);
  if (!new RegExp(`^${prefix}[0-9a-f]{64}$`, "u").test(identity)) {
    throw new BrokerReportContractError();
  }
  return identity;
}
