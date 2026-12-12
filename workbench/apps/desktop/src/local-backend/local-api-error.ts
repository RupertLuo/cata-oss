import type { StableErrorBody } from "./contracts";
import type { AppFailure, SafeDiagnostic } from "./app-failure";

const recordedFailures = new WeakSet<object>();

export class LocalApiError extends Error implements AppFailure {
  readonly status: number;
  readonly code: string;
  readonly action: string | null;
  readonly retryable: boolean | null;
  readonly diagnostic: SafeDiagnostic | null;

  constructor(status: number, body: StableErrorBody) {
    super(body.message);
    this.name = "LocalApiError";
    this.status = status;
    this.code = body.code;
    this.action = body.action ?? null;
    this.retryable = body.retryable ?? null;
    this.diagnostic = body.diagnostic ?? null;
  }

  static network(): LocalApiError {
    return new LocalApiError(0, {
      code: "network_unavailable",
      message: "Cata Local Backend is unavailable.",
      action: "Wait for the desktop service to reconnect, then retry.",
      retryable: true,
    });
  }

  static contract(): LocalApiError {
    return new LocalApiError(502, {
      code: "response_contract_invalid",
      message: "Cata Local Backend returned an unsupported response.",
      action: "Restart Cata with the pinned runtime.",
      retryable: false,
    });
  }
}

/** Marks the exact rejection whose normalized failure was already durably emitted by its owner. */
export function markLocalApiFailureRecorded(error: LocalApiError): void {
  markFailureDiagnosticRecorded(error);
}

/** Prevents status-owning consumers from durably recording the same owned rejection twice. */
export function isLocalApiFailureRecorded(error: unknown): boolean {
  return error instanceof LocalApiError && isFailureDiagnosticRecorded(error);
}

/** Marks any object rejection whose diagnostic was already emitted by its exact Promise owner. */
export function markFailureDiagnosticRecorded(error: unknown): void {
  if (isWeakKey(error)) recordedFailures.add(error);
}

/** Lets downstream status consumers observe an owned rejection without writing it twice. */
export function isFailureDiagnosticRecorded(error: unknown): boolean {
  return isWeakKey(error) && recordedFailures.has(error);
}

function isWeakKey(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}
