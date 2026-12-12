// Boundary: Renderer failure reporting; sends only normalized diagnostics to the Electron bridge.

import { toAppFailure, type AppFailure, type FailureSource } from "../local-backend/app-failure";
import {
  isFailureDiagnosticRecorded,
  LocalApiError,
} from "../local-backend/local-api-error";

type DiagnosticLevel = "error" | "warn";

let removeGlobalListeners: (() => void) | null = null;

const RENDERER_FAILURE = {
  status: null,
  code: "renderer_failure",
  message: "The Renderer operation failed without a structured cause.",
  action: null,
  retryable: null,
  diagnostic: null,
} satisfies AppFailure;

export function recordFailure(
  operation: string,
  error: unknown,
  level: DiagnosticLevel = "error",
): void {
  if (isFailureDiagnosticRecorded(error)) return;
  recordNormalizedFailure(operation, toAppFailure(error, RENDERER_FAILURE), level, "renderer");
}

/** Records only failures that were not already normalized and owned by the Local API boundary. */
export function recordUnexpectedFailure(operation: string, error: unknown): void {
  if (error instanceof LocalApiError) return;
  recordFailure(operation, error);
}

/** Converts a rejected status-owned Promise into an exact durable Renderer diagnostic. */
export const recordFailureHandler = (operation: string) => (error: unknown): void => {
  recordFailure(operation, error);
};

export function invokeAndRecordFailure(
  operation: string,
  action: () => Promise<unknown> | unknown,
): void {
  void (async () => action())()
    .catch(recordFailureHandler(operation));
}

export const recordFailureOrNullHandler = (operation: string) => (error: unknown): null => {
  recordFailure(operation, error);
  return null;
};

/** Records the trusted, already-normalized failures emitted by the Local API transport. */
export function recordLocalApiFailure(operation: string, failure: AppFailure): void {
  const localError = new LocalApiError(failure.status ?? 0, failure);
  recordNormalizedFailure(
    localApiOperation(operation, failure.code === "response_contract_invalid"),
    toAppFailure(localError, RENDERER_FAILURE),
    "error",
    "local-api",
  );
}

/** Records a trusted, already-normalized failure produced by an allowlisted renderer boundary. */
export function recordStructuredFailure(
  operation: string,
  failure: AppFailure,
  level: DiagnosticLevel = "error",
): void {
  const normalized = toAppFailure(
    new LocalApiError(failure.status ?? 0, failure),
    RENDERER_FAILURE,
  );
  recordNormalizedFailure(
    operation,
    normalized,
    level,
    normalized.diagnostic?.source ?? "renderer",
  );
}

function recordNormalizedFailure(
  operation: string,
  failure: AppFailure,
  level: DiagnosticLevel,
  fallbackSource: FailureSource,
): void {
  const record = window.catalystDesktop?.diagnostics?.record;
  if (!record) return;

  try {
    void record(toDiagnosticRecord(operation, level, failure, fallbackSource)).catch(() => {
      // Never feed a failed diagnostics bridge back into itself; keep the fallback metadata static.
      reportRendererDiagnosticSinkFailure("renderer.bridge.record");
    });
  } catch {
    reportRendererDiagnosticSinkFailure("renderer.bridge.invoke");
  }
}

function reportRendererDiagnosticSinkFailure(operation: string): void {
  try {
    console.error(`[catalyst-diagnostics] ${operation}:diagnostic_sink_failed`);
  } catch {
    // The only non-recursive Renderer fallback is unavailable; preserve the original operation.
  }
}

export const recordBestEffortFailure = (operation: string, error: unknown): void =>
  recordFailure(operation, error, "warn");

export const recordBestEffortFailureHandler = (operation: string) => (error: unknown): void => {
  recordFailure(operation, error, "warn");
};

export const recordBestEffortFailureOrNullHandler = (operation: string) => (error: unknown): null => {
  recordFailure(operation, error, "warn");
  return null;
};

export function exportDiagnosticBundle(): ReturnType<
  Window["catalystDesktop"]["diagnostics"]["exportBundle"]
> {
  return window.catalystDesktop.diagnostics.exportBundle();
}

export function exportLocalDiagnosis(): ReturnType<
  Window["catalystDesktop"]["diagnostics"]["exportLocalDiagnosis"]
> {
  return window.catalystDesktop.diagnostics.exportLocalDiagnosis();
}

export function copySupportSummary() {
  return window.catalystDesktop.diagnostics.copySupportSummary();
}

export function copyLocalGuidance() {
  return window.catalystDesktop.diagnostics.copyLocalGuidance();
}

/** Installs one removable pair of passive global listeners without changing event propagation. */
export function installGlobalErrorDiagnostics(): () => void {
  if (removeGlobalListeners) return removeGlobalListeners;

  const onError = (event: ErrorEvent): void => recordFailure("window.error", event.error);
  const onUnhandledRejection = (event: PromiseRejectionEvent): void =>
    recordFailure("window.unhandledrejection", event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  let disposed = false;
  const remove = (): void => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    if (removeGlobalListeners === remove) removeGlobalListeners = null;
  };
  removeGlobalListeners = remove;
  return remove;
}

function toDiagnosticRecord(
  operation: string,
  level: DiagnosticLevel,
  failure: AppFailure,
  fallbackSource: FailureSource,
): Parameters<Window["catalystDesktop"]["diagnostics"]["record"]>[0] {
  const diagnostic = failure.diagnostic;
  const rawCode = diagnostic?.rawCode !== null && diagnostic?.rawCode !== undefined
    && isSafeRawCode(diagnostic.rawCode)
    ? diagnostic.rawCode
    : null;
  const rawDiagnostic = diagnostic && (
    rawCode !== null
    || diagnostic.rawMessage !== null
    || diagnostic.rawAction !== null
  )
    ? {
      ...(rawCode === null ? {} : { rawCode }),
      ...(diagnostic.rawMessage === null ? {} : { rawMessage: diagnostic.rawMessage }),
      ...(diagnostic.rawAction === null ? {} : { rawAction: diagnostic.rawAction }),
    }
    : null;
  return {
    level,
    source: diagnostic?.source ?? fallbackSource,
    operation: safeOperation(operation, fallbackSource),
    ...(failure.status === null ? {} : { status: failure.status }),
    code: failure.code,
    message: failure.message,
    ...(failure.action === null ? {} : { action: failure.action }),
    ...(failure.retryable === null ? {} : { retryable: failure.retryable }),
    ...(rawDiagnostic === null ? {} : { diagnostic: rawDiagnostic }),
  };
}

function localApiOperation(operation: string, classifyResource: boolean): string {
  const [rawMethod, rawPath] = operation.split(" ", 2);
  const method = rawMethod?.toLowerCase();
  if (!(method === "get" || method === "post" || method === "put" || method === "delete")) {
    return "local-api.request";
  }
  const resource = classifyResource ? rawPath
    ?.split("?", 1)[0]
    ?.split("/")
    .filter(Boolean)
    .slice(1, 2)[0] : undefined;
  return resource && /^[A-Za-z0-9-]{1,32}$/.test(resource)
    ? `local-api.${method}.${resource}`
    : `local-api.${method}`;
}

function safeOperation(operation: string, fallbackSource: FailureSource): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(operation)
    ? operation
    : `${fallbackSource}.failure`;
}

function isSafeCode(value: string): boolean {
  return /^[A-Za-z0-9_]{1,64}$/.test(value);
}

function isSafeRawCode(value: string): boolean {
  return isSafeCode(value) || /^-[0-9]{1,10}$/.test(value);
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => removeGlobalListeners?.());
}
