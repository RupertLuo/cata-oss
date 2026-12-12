// Boundary: strict Renderer contracts for the Local Backend-owned Transfer Station.

export type TransferSourceRef =
  | { kind: "wechat"; articleId: string; canonicalUrl: string }
  | { kind: "rss"; articleId: string; canonicalUrl: string }
  | { kind: "followedCompany"; unifiedSocialCreditCode: string }
  | { kind: "brokerReport"; reportId: string }
  | { kind: "file"; absolutePath: string };

export type TransferSourceKind = TransferSourceRef["kind"];
export type TransferStationItemStatus = "preparing" | "ready" | "failed";

export interface TransferStationItemError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface TransferStationItem {
  id: string;
  sourceKind: TransferSourceKind;
  sourceKey?: string;
  inReadlist?: boolean;
  favoritedAt?: number | null;
  title: string;
  status: TransferStationItemStatus;
  error: TransferStationItemError | null;
  createdAt: number;
  updatedAt: number;
}

export interface TransferStationSnapshot {
  items: TransferStationItem[];
}

export type DraftInsert =
  | { kind: "attachment"; path: string }
  | { kind: "quote"; title: string; text: string };

export function decodeTransferStationSnapshot(value: unknown): TransferStationSnapshot {
  const root = exact(value, ["items"]);
  if (!Array.isArray(root.items) || root.items.length > 1_000) invalid();
  const items = root.items.map(decodeTransferStationItem);
  if (new Set(items.map((item) => item.id)).size !== items.length) invalid();
  return { items };
}

export function decodeDraftInsert(value: unknown): DraftInsert {
  const root = record(value);
  if (root.kind === "attachment") {
    exact(value, ["kind", "path"]);
    const path = boundedString(root.path, 1, 4_096);
    if (!absolutePath(path)) invalid();
    return { kind: "attachment", path };
  }
  if (root.kind === "quote") {
    exact(value, ["kind", "title", "text"]);
    return {
      kind: "quote",
      title: boundedString(root.title, 1, 4_096),
      text: boundedString(root.text, 1, 64 * 1_024),
    };
  }
  return invalid();
}

export function encodeTransferSource(source: TransferSourceRef): TransferSourceRef {
  switch (source.kind) {
    case "wechat":
    case "rss":
      return {
        kind: source.kind,
        articleId: source.articleId,
        canonicalUrl: source.canonicalUrl,
      };
    case "followedCompany":
      return {
        kind: source.kind,
        unifiedSocialCreditCode: source.unifiedSocialCreditCode,
      };
    case "brokerReport":
      return { kind: source.kind, reportId: source.reportId };
    case "file":
      return { kind: source.kind, absolutePath: source.absolutePath };
  }
}

function decodeTransferStationItem(value: unknown): TransferStationItem {
  const raw = record(value);
  const libraryKeys = ["sourceKey", "inReadlist", "favoritedAt"].filter((key) => key in raw);
  const item = exact(value, [
    ...libraryKeys,
    "id",
    "sourceKind",
    "title",
    "status",
    "error",
    "createdAt",
    "updatedAt",
  ]);
  if (libraryKeys.length !== 0 && libraryKeys.length !== 3) invalid();
  if (libraryKeys.length && (typeof item.inReadlist !== "boolean" || (!item.inReadlist && item.favoritedAt === null))) invalid();
  const status = oneOf(item.status, ["preparing", "ready", "failed"] as const);
  const error = item.error === null ? null : decodeError(item.error);
  if ((status === "failed") !== (error !== null)) invalid();
  const createdAt = nonNegativeInteger(item.createdAt);
  const updatedAt = nonNegativeInteger(item.updatedAt);
  if (updatedAt < createdAt) invalid();
  return {
    ...(libraryKeys.length ? { sourceKey: boundedString(item.sourceKey, 1, 8192), inReadlist: item.inReadlist as boolean, favoritedAt: item.favoritedAt === null ? null : nonNegativeInteger(item.favoritedAt) } : {}),
    id: boundedString(item.id, 1, 200),
    sourceKind: oneOf(item.sourceKind, [
      "wechat",
      "rss",
      "followedCompany",
      "brokerReport",
      "file",
    ] as const),
    title: boundedString(item.title, 1, 4_096),
    status,
    error,
    createdAt,
    updatedAt,
  };
}

function decodeError(value: unknown): TransferStationItemError {
  const error = exact(value, ["code", "message", "retryable"]);
  if (typeof error.retryable !== "boolean") invalid();
  return {
    code: boundedString(error.code, 1, 200),
    message: boundedString(error.message, 1, 4_096),
    retryable: error.retryable,
  };
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const valueRecord = record(value);
  const actual = Object.keys(valueRecord).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) invalid();
  return valueRecord;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function boundedString(value: unknown, minimum: number, maximum: number): string {
  if (
    typeof value !== "string"
    || value.length < minimum
    || value.length > maximum
    || value.includes("\0")
  ) invalid();
  return value;
}

function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid();
  return Number(value);
}

function oneOf<const T extends readonly string[]>(value: unknown, values: T): T[number] {
  if (typeof value !== "string" || !values.includes(value)) invalid();
  return value as T[number];
}

function absolutePath(value: string): boolean {
  return value.startsWith("/")
    || /^[A-Za-z]:[\\/]/u.test(value)
    || value.startsWith("\\\\");
}

function invalid(): never {
  throw new Error("transfer_station_response_contract_invalid");
}
