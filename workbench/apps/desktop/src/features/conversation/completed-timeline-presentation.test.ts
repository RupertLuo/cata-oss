import { describe, expect, it } from "vitest";
import type { ItemResource, TurnResource } from "../../local-backend/contracts";
import {
  buildConversationTimelineRows,
  MAX_PROCESS_ITEMS_PER_TIMELINE_ROW,
} from "./conversation-timeline-view-model";
import { completedTimelinePresentation } from "./completed-timeline-presentation";

const item = (id: string, kind: ItemResource["kind"]): ItemResource => ({
  id,
  kind,
  state: "completed",
  text: id,
});
const source: TurnResource = {
  id: "turn",
  state: "completed",
  items: [
    item("question", "userMessage"),
    item("progress", "agentMessage"),
    item("read", "commandExecution"),
    item("answer", "userInput"),
    item("progress2", "agentMessage"),
    item("write", "commandExecution"),
    item("final", "agentMessage"),
  ],
};

describe("completed timeline presentation", () => {
  it("keeps questions, QA answers, and the last reply while restoring every original row on expansion", () => {
    const original = buildConversationTimelineRows([source]);
    const collapsed = completedTimelinePresentation(original, new Set());
    expect(
      collapsed.rows.flatMap((row) =>
        row.kind === "user"
          ? [row.item.id]
          : row.kind === "segment"
            ? [row.agentItem?.id]
            : [],
      ),
    ).toEqual(["question", "answer", "final"]);
    expect(collapsed.processCounts.get("turn")).toBe(4);
    expect(collapsed.firstProcessKeys.get("turn")).toBe(
      original.find((row) => row.kind === "segment")?.key,
    );
    expect(
      completedTimelinePresentation(original, new Set(["turn"])).rows,
    ).toEqual(original);
    expect(original.filter((row) => row.kind === "segment")).toHaveLength(3);
  });

  it.each(["inProgress", "failed", "interrupted"] as const)(
    "preserves all original streaming and failure rows for %s",
    (state) => {
      const rows = buildConversationTimelineRows([{ ...source, state }]);
      expect(completedTimelinePresentation(rows, new Set()).rows).toEqual(rows);
      expect(
        completedTimelinePresentation(rows, new Set()).processCounts.size,
      ).toBe(0);
    },
  );

  it("does not hide errors or a turn without a final assistant reply", () => {
    for (const items of [
      [...source.items, item("error", "error")],
      [item("question", "userMessage"), item("tool", "commandExecution")],
      [
        ...source.items,
        { ...item("failed", "commandExecution"), activityStatus: "failed" },
      ],
    ]) {
      const rows = buildConversationTimelineRows([{ ...source, items }]);
      expect(completedTimelinePresentation(rows, new Set()).rows).toEqual(rows);
    }
  });

  it("keeps the bounded 20-item process chunks when a large completed turn is expanded", () => {
    const rows = buildConversationTimelineRows([
      {
        ...source,
        items: [
          item("question", "userMessage"),
          ...Array.from({ length: 65 }, (_, n) =>
            item(`tool-${n}`, "commandExecution"),
          ),
          item("final", "agentMessage"),
        ],
      },
    ]);
    const expanded = completedTimelinePresentation(rows, new Set(["turn"]));
    expect(expanded.rows).toEqual(rows);
    expect(
      expanded.rows
        .filter((row) => row.kind === "segment")
        .every(
          (row) =>
            row.processItems.length <= MAX_PROCESS_ITEMS_PER_TIMELINE_ROW,
        ),
    ).toBe(true);
    expect(expanded.processCounts.get("turn")).toBe(65);
    expect(expanded.firstProcessKeys.get("turn")).toBe(
      rows.find((row) => row.kind === "segment")?.key,
    );
  });

  it.each([
    {
      ...item("recovered", "commandExecution"),
      exitCode: 1,
      errorMessage: "Formula evaluation failed",
    },
    {
      ...item("recovered", "mcpToolCall"),
      activityStatus: "failed",
      toolSuccess: false,
    },
    {
      ...item("recovered", "error"),
      willRetry: true,
      errorMessage: "Reconnecting",
    },
  ])(
    "folds recovered history before a successful final reply: $kind",
    (recovered) => {
      const turn = {
        ...source,
        items: [
          ...source.items.slice(0, -1),
          recovered,
          item("verified", "commandExecution"),
          item("final", "agentMessage"),
        ],
      };
      const original = buildConversationTimelineRows([turn]);
      const collapsed = completedTimelinePresentation(original, new Set());
      expect(collapsed.processCounts.has("turn")).toBe(true);
      expect(
        collapsed.rows
          .filter((row) => row.kind === "segment")
          .map((row) => row.agentItem?.id),
      ).toEqual(["final"]);
      expect(
        collapsed.rows
          .filter((row) => row.kind === "user")
          .map((row) => row.item.id),
      ).toEqual(["question", "answer"]);
      expect(
        completedTimelinePresentation(original, new Set(["turn"])).rows,
      ).toEqual(original);
    },
  );

  it.each([
    { ...item("unhandled", "commandExecution"), exitCode: 1 },
    { ...item("unhandled", "mcpToolCall"), toolSuccess: false },
    { ...item("unhandled", "error"), willRetry: true },
  ])(
    "keeps unhandled errors after the last reply visible: $kind",
    (unhandled) => {
      const original = buildConversationTimelineRows([
        { ...source, items: [...source.items, unhandled] },
      ]);
      expect(
        completedTimelinePresentation(original, new Set()).processCounts.size,
      ).toBe(0);
      expect(completedTimelinePresentation(original, new Set()).rows).toEqual(
        original,
      );
    },
  );

  it("keeps the last visible reply when a trailing empty assistant placeholder exists", () => {
    const original = buildConversationTimelineRows([
      {
        ...source,
        items: [
          ...source.items,
          { ...item("empty", "agentMessage"), text: "  " },
        ],
      },
    ]);
    const collapsed = completedTimelinePresentation(original, new Set());
    expect(
      collapsed.rows
        .filter((row) => row.kind === "segment")
        .map((row) => row.agentItem?.id),
    ).toEqual(["final"]);
  });

  it("treats an image-only assistant reply as visible and restores earlier media on expansion", () => {
    const original = buildConversationTimelineRows([
      {
        ...source,
        items: [
          ...source.items,
          {
            ...item("image", "imageGeneration"),
            savedPath: "/task/generated.png",
          },
          { ...item("image-final", "agentMessage"), text: "" },
        ],
      },
    ]);
    const collapsed = completedTimelinePresentation(original, new Set());
    expect(
      collapsed.rows
        .filter((row) => row.kind === "segment")
        .map((row) => row.agentItem?.id),
    ).toEqual(["image-final"]);
    const final = collapsed.rows.find((row) => row.kind === "segment");
    expect(
      final?.imagePresentation.imagesByAgentItemId.get("image-final")?.[0]
        .savedPath,
    ).toBe("/task/generated.png");
    expect(
      completedTimelinePresentation(original, new Set(["turn"])).rows,
    ).toEqual(original);
  });
});
