// Boundary: pure history-rerun domain planning; no renderer or platform dependencies.

import type { ThreadResource } from "../../local-backend/contracts";

export type HistoryRerunPlanningErrorCode =
  | "history_message_not_found"
  | "history_message_ambiguous"
  | "history_message_invalid"
  | "history_turn_in_progress";

export class HistoryRerunPlanningError extends Error {
  readonly code: HistoryRerunPlanningErrorCode;

  constructor(code: HistoryRerunPlanningErrorCode, message: string) {
    super(message);
    this.name = "HistoryRerunPlanningError";
    this.code = code;
  }
}

export class HistoryRerunWorkflowError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HistoryRerunWorkflowError";
    this.code = code;
  }
}

export interface HistoryRerunPlan {
  sourceThreadId: string;
  targetTurnId: string;
  targetItemId: string;
  originalPrompt: string;
  predecessorTurnId: string | null;
  firstTurn: boolean;
}

export function planHistoryRerun(
  thread: ThreadResource,
  itemId: string,
): HistoryRerunPlan {
  const matches = thread.turns.flatMap((turn, turnIndex) =>
    turn.items
      .filter((item) => item.id === itemId)
      .map((item) => ({ item, turn, turnIndex })),
  );
  if (matches.length === 0) {
    throw new HistoryRerunPlanningError(
      "history_message_not_found",
      "The selected historical message no longer exists.",
    );
  }
  if (matches.length > 1) {
    throw new HistoryRerunPlanningError(
      "history_message_ambiguous",
      "The selected item identifier is not unique in this thread.",
    );
  }

  const [{ item, turn, turnIndex }] = matches;
  if (
    item.kind !== "userMessage"
    || !item.text?.trim()
    || !turn.id.trim()
    || !thread.id.trim()
  ) {
    throw new HistoryRerunPlanningError(
      "history_message_invalid",
      "Only a non-empty user message from a native Turn can be rerun.",
    );
  }
  const predecessor = turnIndex === 0 ? undefined : thread.turns[turnIndex - 1];
  if (turn.state === "inProgress" || predecessor?.state === "inProgress") {
    throw new HistoryRerunPlanningError(
      "history_turn_in_progress",
      "Wait for the active Turn to finish before creating a historical branch.",
    );
  }
  if (predecessor && !predecessor.id.trim()) {
    throw new HistoryRerunPlanningError(
      "history_message_invalid",
      "The predecessor does not have a native Turn identifier.",
    );
  }

  return {
    sourceThreadId: thread.id,
    targetTurnId: turn.id,
    targetItemId: item.id,
    originalPrompt: item.text,
    predecessorTurnId: predecessor?.id ?? null,
    firstTurn: predecessor === undefined,
  };
}
