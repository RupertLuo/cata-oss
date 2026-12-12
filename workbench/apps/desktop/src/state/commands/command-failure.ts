import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import {
  HistoryRerunPlanningError,
  HistoryRerunWorkflowError,
} from "../domain/history-rerun";

interface FailureFallback {
  code: string;
  message: string;
  action?: string | null;
  retryable?: boolean | null;
}

/** Normalizes command failures while retaining stable workflow errors created in Renderer state. */
export function toCommandFailure(
  error: unknown,
  fallback: FailureFallback,
): AppFailure {
  const workflow = error instanceof HistoryRerunPlanningError
    || error instanceof HistoryRerunWorkflowError
    ? error
    : null;
  return toAppFailure(error, {
    status: null,
    code: workflow?.code ?? fallback.code,
    message: workflow?.message ?? fallback.message,
    action: fallback.action ?? null,
    retryable: fallback.retryable ?? null,
    diagnostic: null,
  });
}
