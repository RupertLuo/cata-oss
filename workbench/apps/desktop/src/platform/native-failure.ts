import { decodeStableError } from "../local-backend/app-failure";
import { LocalApiError } from "../local-backend/local-api-error";

export interface NativeFailureResult {
  status: "failed" | "unavailable";
  code: string;
  message?: string;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

export function isNativeFailureResult(value: unknown): value is NativeFailureResult {
  return typeof value === "object"
    && value !== null
    && "status" in value
    && (value.status === "failed" || value.status === "unavailable");
}

export function nativeOperationError(
  failure: NativeFailureResult,
  fallback: { code: string; message: string; action?: string | null },
): LocalApiError {
  return new LocalApiError(0, decodeStableError({
    code: failure.code || fallback.code,
    message: failure.message ?? fallback.message,
    action: fallback.action ?? undefined,
    retryable: true,
    diagnostic: failure.diagnostic,
  }));
}
