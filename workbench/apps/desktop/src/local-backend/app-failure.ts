import { LocalApiError } from "./local-api-error";

export type FailureSource = "runtime" | "local-core" | "local-api" | "renderer" | "electron" | "native";

export interface SafeDiagnostic {
  source: FailureSource;
  rawCode: string | null;
  rawMessage: string | null;
  rawAction: string | null;
}

export interface AppFailure {
  status: number | null;
  code: string;
  message: string;
  action: string | null;
  retryable: boolean | null;
  diagnostic: SafeDiagnostic | null;
}

export interface FailureSnapshot extends AppFailure {
  occurredAtMs: number | null;
}

export interface FailureSnapshotFallback {
  code: string | null;
  message: string;
  action: string | null;
  occurredAtMs: number | null;
}

const DEFAULT_FAILURE = {
  code: "request_failed",
  message: "Cata Local Backend rejected the request.",
} as const;
const MAX_CODE_LENGTH = 64;
const MAX_SNAPSHOT_CODE_LENGTH = 256;
const MAX_TEXT_LENGTH = 2_048;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const HTTP_URL = /\bhttps?:\/\/[^\s<>"']+/giu;
const QUOTED_PATH = /(["'])((?:file:\/\/|\\\\|[A-Za-z]:[\\/]|\/)[^"'<>|\r\n]*)\1/giu;
const UNQUOTED_PATHS = [
  /file:\/\/[^\s"'<>]+/giu,
  /\\\\[^\\/\s"'<>|?*]+[\\/][^\s"'<>|?*]+/gu,
  /\b[A-Za-z]:[\\/][^\s"'<>|?*]+/gu,
  /(?<![:/A-Za-z0-9_])\/(?:[^/\s"'<>]+\/)*[^\s"'<>]*/gu,
];
const FAILURE_SOURCES = new Set<FailureSource>([
  "runtime",
  "local-core",
  "local-api",
  "renderer",
  "electron",
  "native",
]);

/** Decodes only the bounded, renderer-safe portion of a Local Backend error body. */
export function decodeStableError(value: unknown): AppFailure {
  if (!isRecord(value)) return defaultFailure();

  return {
    status: null,
    code: safeCode(value.code) ?? DEFAULT_FAILURE.code,
    message: safeText(value.message) ?? DEFAULT_FAILURE.message,
    action: safeText(value.action),
    retryable: typeof value.retryable === "boolean" ? value.retryable : null,
    diagnostic: decodeDiagnostic(value.diagnostic),
  };
}

/** Strictly decodes an additive historical failure, or synthesizes an old code-only fixture. */
export function decodeFailureSnapshot(
  value: unknown,
  fallback: FailureSnapshotFallback,
): FailureSnapshot | null {
  const fallbackCode = fallback.code === null ? null : safeSnapshotCode(fallback.code);
  const fallbackMessage = safeText(fallback.message);
  const fallbackAction = fallback.action === null ? null : safeText(fallback.action);
  const fallbackOccurredAtMs = fallback.occurredAtMs === null
    ? null
    : safeTimestamp(fallback.occurredAtMs);
  if (
    fallbackCode !== fallback.code
    || fallbackMessage === null
    || fallbackAction !== fallback.action
    || (fallback.occurredAtMs !== null && fallbackOccurredAtMs === null)
  ) throw new TypeError("Invalid failure snapshot fallback.");

  if (value === null || value === undefined) {
    if (fallbackCode === null) return null;
    return {
      status: null,
      code: fallbackCode,
      message: fallbackMessage,
      action: fallbackAction,
      retryable: null,
      diagnostic: null,
      occurredAtMs: fallbackOccurredAtMs,
    };
  }
  if (!hasExactKeys(value, ["code", "message", "action", "occurredAtMs", "diagnostic"])) {
    throw new TypeError("Invalid failure snapshot.");
  }
  const code = safeSnapshotCode(value.code);
  const message = safeText(value.message);
  const action = value.action === null ? null : safeText(value.action);
  const occurredAtMs = safeTimestamp(value.occurredAtMs);
  const diagnostic = decodeExactDiagnostic(value.diagnostic);
  if (
    code === null
    || message === null
    || (value.action !== null && action === null)
    || occurredAtMs === null
    || (fallbackCode !== null && fallbackCode !== code)
  ) throw new TypeError("Invalid failure snapshot.");
  return {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic,
    occurredAtMs,
  };
}

/** Normalizes unknown thrown values without exposing incidental error data. */
export function toAppFailure(error: unknown, fallback: AppFailure): AppFailure {
  const safeFallback = normalizeAppFailure(fallback);
  if (!(error instanceof LocalApiError)) return safeFallback;

  return {
    ...normalizeAppFailure(error),
    status: safeStatus(error.status),
  };
}

/** Re-decodes a failure before it crosses a customer-visible or clipboard boundary. */
export function normalizeAppFailure(value: unknown): AppFailure {
  const decoded = decodeStableError(value);
  return {
    ...decoded,
    status: isRecord(value) ? safeStatus(value.status) : null,
  };
}

function defaultFailure(): AppFailure {
  return {
    status: null,
    code: DEFAULT_FAILURE.code,
    message: DEFAULT_FAILURE.message,
    action: null,
    retryable: null,
    diagnostic: null,
  };
}

function decodeDiagnostic(value: unknown): SafeDiagnostic | null {
  if (!isRecord(value) || !isFailureSource(value.source)) return null;
  return {
    source: value.source,
    rawCode: safeRawCode(value.rawCode),
    rawMessage: sanitizeDiagnosticText(value.rawMessage),
    rawAction: sanitizeDiagnosticText(value.rawAction),
  };
}

function decodeExactDiagnostic(value: unknown): SafeDiagnostic | null {
  if (value === null) return null;
  if (!hasExactKeys(value, ["source", "rawCode", "rawMessage", "rawAction"])) {
    throw new TypeError("Invalid failure diagnostic.");
  }
  const decoded = decodeDiagnostic(value);
  if (
    decoded === null
    || (value.rawCode !== null && decoded.rawCode === null)
    || (value.rawMessage !== null && decoded.rawMessage === null)
    || (value.rawAction !== null && decoded.rawAction === null)
  ) throw new TypeError("Invalid failure diagnostic.");
  return decoded;
}

function safeCode(value: unknown): string | null {
  return typeof value === "string"
    && value.length <= MAX_CODE_LENGTH
    && /^[A-Za-z0-9_]+$/.test(value)
    ? value
    : null;
}

function safeSnapshotCode(value: unknown): string | null {
  return typeof value === "string"
    && value.length <= MAX_SNAPSHOT_CODE_LENGTH
    && /^[A-Za-z0-9_-]+$/.test(value)
    ? value
    : null;
}

function safeText(value: unknown): string | null {
  return typeof value === "string"
    && isBoundedText(value)
    ? value
    : null;
}

export function sanitizeDiagnosticText(value: unknown): string | null {
  const bounded = safeText(value);
  if (bounded === null) return null;
  const visible = Array.from(bounded)
    .filter((character) => !/[\u0000-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}]/u.test(character))
    .join("");
  if (!visible) return null;
  return Array.from(
    redactUntrustedPaths(redactHttpUrls(redactDiagnosticSecrets(visible))),
  ).slice(0, MAX_TEXT_LENGTH).join("");
}

function safeRawCode(value: unknown): string | null {
  return typeof value === "string"
    && /^(?:[A-Za-z0-9_]{1,64}|-[0-9]{1,10})$/.test(value)
    ? value
    : null;
}

function redactDiagnosticSecrets(value: string): string {
  return value
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*.*$/giu, "$1: [REDACTED]")
    .replace(/\b(access_token|refresh_token|api_key|password|passphrase|secret|session|token)\s*[:=]\s*(["'])[^"']*\2/giu, "$1=[REDACTED]")
    .replace(/\b(access_token|refresh_token|api_key|password|passphrase|secret|session|token)\s*[:=]\s*[^\s,;]+/giu, "$1=[REDACTED]")
    .replace(/\bBearer\s+(?:["'][^"']*["']|[^\s,;]+)/giu, "Bearer [REDACTED]");
}

function redactHttpUrls(value: string): string {
  return value.replace(HTTP_URL, (candidate) => {
    const match = candidate.match(/[.,;:!?)}]+$/u);
    const suffix = match?.[0] ?? "";
    return `[REDACTED]${suffix}`;
  });
}

function redactUntrustedPaths(value: string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const match of value.matchAll(QUOTED_PATH)) {
    const index = match.index ?? 0;
    parts.push(redactUnquotedPaths(value.slice(cursor, index)));
    parts.push(`${match[1]}[PATH]${match[1]}`);
    cursor = index + match[0].length;
  }
  parts.push(redactUnquotedPaths(value.slice(cursor)));
  return parts.join("");
}

function redactUnquotedPaths(value: string): string {
  let firstPathStart: number | null = null;
  for (const pattern of UNQUOTED_PATHS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(value);
    if (match && (firstPathStart === null || match.index < firstPathStart)) {
      firstPathStart = match.index;
    }
  }
  return firstPathStart === null
    ? value
    : `${value.slice(0, firstPathStart)}[PATH]`;
}

function isBoundedText(value: string): boolean {
  let length = 0;
  for (const _codePoint of value) {
    length += 1;
    if (length > MAX_TEXT_LENGTH) return false;
  }
  return length > 0;
}

function safeStatus(value: unknown): number | null {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 0
    && value <= 599
    ? value
    : null;
}

function safeTimestamp(value: unknown): number | null {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_TIMESTAMP
    ? value
    : null;
}

function hasExactKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function isFailureSource(value: unknown): value is FailureSource {
  return typeof value === "string" && FAILURE_SOURCES.has(value as FailureSource);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
