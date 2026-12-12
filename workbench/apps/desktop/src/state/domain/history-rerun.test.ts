// Boundary: pure history-rerun domain policy tests.

import { describe, expect, it } from "vitest";

import type { ThreadResource, TurnState } from "../../local-backend/contracts";
import {
  HistoryRerunPlanningError,
  planHistoryRerun,
} from "./history-rerun";

describe("planHistoryRerun", () => {
  it.each([
    ["user-1", "turn-1", null, true],
    ["user-2", "turn-2", "turn-1", false],
    ["user-3", "turn-3", "turn-2", false],
  ] as const)(
    "maps %s to its enclosing Turn and immediate predecessor",
    (itemId, targetTurnId, predecessorTurnId, firstTurn) => {
      expect(planHistoryRerun(thread(), itemId)).toEqual({
        sourceThreadId: "source",
        targetTurnId,
        targetItemId: itemId,
        originalPrompt: `prompt ${itemId.at(-1)}`,
        predecessorTurnId,
        firstTurn,
      });
    },
  );

  it.each(["completed", "interrupted", "failed"] as const)(
    "accepts a %s target Turn",
    (state) => {
      const source = thread();
      source.turns[1].state = state;
      expect(planHistoryRerun(source, "user-2").targetTurnId).toBe("turn-2");
    },
  );

  it.each([
    ["missing", "history_message_not_found"],
    ["agent-2", "history_message_invalid"],
  ] as const)("rejects %s with %s", (itemId, code) => {
    expectPlanningCode(() => planHistoryRerun(thread(), itemId), code);
  });

  it("rejects a duplicate item identifier across Turns", () => {
    const source = thread();
    source.turns[2].items[0].id = "user-2";
    expectPlanningCode(
      () => planHistoryRerun(source, "user-2"),
      "history_message_ambiguous",
    );
  });

  it("rejects a blank user message", () => {
    const source = thread();
    source.turns[1].items[0].text = " \n ";
    expectPlanningCode(
      () => planHistoryRerun(source, "user-2"),
      "history_message_invalid",
    );
  });

  it("rejects an in-progress target Turn", () => {
    const source = thread();
    source.turns[1].state = "inProgress";
    expectPlanningCode(
      () => planHistoryRerun(source, "user-2"),
      "history_turn_in_progress",
    );
  });

  it("rejects an in-progress predecessor Turn", () => {
    const source = thread();
    source.turns[0].state = "inProgress";
    expectPlanningCode(
      () => planHistoryRerun(source, "user-2"),
      "history_turn_in_progress",
    );
  });
});

function expectPlanningCode(operation: () => unknown, code: string) {
  try {
    operation();
    throw new Error("expected planning to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(HistoryRerunPlanningError);
    expect((error as HistoryRerunPlanningError).code).toBe(code);
  }
}

function thread(): ThreadResource {
  return {
    id: "source",
    name: null,
    preview: "prompt 1",
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "D:/workspace",
    turns: [
      turn("turn-1", "user-1", "prompt 1"),
      turn("turn-2", "user-2", "prompt 2"),
      turn("turn-3", "user-3", "prompt 3"),
    ],
  };
}

function turn(id: string, userItemId: string, text: string, state: TurnState = "completed") {
  return {
    id,
    state,
    items: [
      { id: userItemId, kind: "userMessage" as const, state: "completed" as const, text },
      { id: `agent-${id.at(-1)}`, kind: "agentMessage" as const, state: "completed" as const, text: "done" },
    ],
  };
}
