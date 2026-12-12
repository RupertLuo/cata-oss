import { describe, expect, it } from "vitest";

import type { ItemResource, TurnResource } from "../../local-backend/contracts";
import {
  buildConversationTimelineRows,
  MAX_PROCESS_ITEMS_PER_TIMELINE_ROW,
} from "./conversation-timeline-view-model";

function item(
  id: string,
  kind: ItemResource["kind"],
  extras: Partial<ItemResource> = {},
): ItemResource {
  return { id, kind, state: "completed", ...extras };
}

function turn(items: ItemResource[], state: TurnResource["state"] = "completed"): TurnResource {
  return { id: "turn-1", state, items };
}

describe("buildConversationTimelineRows", () => {
  it("splits one large turn into stable user, segment, and footer rows", () => {
    const rows = buildConversationTimelineRows([turn([
      item("user-1", "userMessage", { text: "question" }),
      item("reasoning-1", "reasoning"),
      item("agent-1", "agentMessage", { text: "first" }),
      item("command-1", "commandExecution", { command: "pwd" }),
      item("agent-2", "agentMessage", { text: "second" }),
    ])]);

    expect(rows.map((row) => [row.kind, row.key])).toEqual([
      ["user", "user:turn-1:user-1"],
      ["segment", "segment:turn-1:reasoning-1"],
      ["segment", "segment:turn-1:agent-2"],
      ["footer", "footer:turn-1"],
    ]);
    const segments = rows.filter((row) => row.kind === "segment");
    expect(segments[0]).toMatchObject({
      agentItem: { id: "agent-1" },
      hasProcessAfterAgent: true,
      isLastSegment: false,
      processItems: [{ id: "reasoning-1" }, { id: "command-1" }],
      segmentTurnState: "completed",
    });
    expect(segments[1]).toMatchObject({
      agentItem: { id: "agent-2" },
      hasProcessAfterAgent: false,
      isLastSegment: true,
      processItems: [],
    });
  });

  it("keeps a mid-turn user message between the surrounding agent segments", () => {
    const rows = buildConversationTimelineRows([turn([
      item("user-1", "userMessage"),
      item("agent-1", "agentMessage"),
      item("command-1", "commandExecution"),
      item("user-2", "userMessage"),
      item("reasoning-2", "reasoning"),
      item("agent-2", "agentMessage"),
    ], "inProgress")]);

    expect(rows.map((row) => row.key)).toEqual([
      "user:turn-1:user-1",
      "segment:turn-1:agent-1",
      "user:turn-1:user-2",
      "segment:turn-1:reasoning-2",
      "footer:turn-1",
    ]);
    const segments = rows.filter((row) => row.kind === "segment");
    expect(segments.map((row) => row.segmentTurnState)).toEqual(["completed", "inProgress"]);
  });

  it("removes generated-image plumbing items and associates the image with its agent row", () => {
    const rows = buildConversationTimelineRows([turn([
      item("image-1", "imageGeneration", {
        savedPath: "D:/workspace/generated_images/chart.png",
        text: "chart",
      }),
      item("view-1", "imageView", {
        text: "D:/workspace/generated_images/chart.png",
      }),
      item("agent-1", "agentMessage", { text: "done" }),
    ])]);

    const segment = rows.find((row) => row.kind === "segment");
    expect(segment).toMatchObject({
      agentItem: { id: "agent-1" },
      processItems: [],
    });
    expect(segment?.kind === "segment"
      ? segment.imagePresentation.imagesByAgentItemId.get("agent-1")
      : undefined).toEqual([{
        id: "image-1",
        description: "chart",
        savedPath: "D:/workspace/generated_images/chart.png",
      }]);
  });

  it("creates a pending segment for an in-progress turn with no process item", () => {
    const rows = buildConversationTimelineRows([turn([
      item("user-1", "userMessage", { text: "question" }),
    ], "inProgress")]);

    expect(rows.map((row) => row.key)).toEqual([
      "user:turn-1:user-1",
      "segment:turn-1:pending",
      "footer:turn-1",
    ]);
    expect(rows[1]).toMatchObject({
      kind: "segment",
      agentItem: undefined,
      isLastSegment: true,
      processItems: [],
      segmentTurnState: "inProgress",
    });
  });

  it("keeps existing row keys stable when live output appends", () => {
    const initial = turn([
      item("user-1", "userMessage"),
      item("agent-1", "agentMessage"),
    ], "inProgress");
    const before = buildConversationTimelineRows([initial]);
    const after = buildConversationTimelineRows([{
      ...initial,
      items: [
        ...initial.items,
        item("command-1", "commandExecution"),
        item("agent-2", "agentMessage"),
      ],
    }]);

    expect(before.filter((row) => row.kind !== "footer").map((row) => row.key)).toEqual([
      "user:turn-1:user-1",
      "segment:turn-1:agent-1",
    ]);
    expect(after.map((row) => row.key)).toEqual([
      "user:turn-1:user-1",
      "segment:turn-1:agent-1",
      "segment:turn-1:agent-2",
      "footer:turn-1",
    ]);
  });

  it("splits a long process into bounded render rows", () => {
    const rows = buildConversationTimelineRows([turn(Array.from({ length: 45 }, (_, index) =>
      item(`tool-${index}`, "commandExecution", { command: `command ${index}` })))]);
    const segments = rows.filter((row) => row.kind === "segment");

    expect(segments).toHaveLength(3);
    expect(segments.every((row) => (
      row.processItems.length <= MAX_PROCESS_ITEMS_PER_TIMELINE_ROW
    ))).toBe(true);
  });

  it("keeps an early streaming process chunk in progress", () => {
    const rows = buildConversationTimelineRows([turn(Array.from(
      { length: MAX_PROCESS_ITEMS_PER_TIMELINE_ROW + 1 },
      (_, index) => item(`tool-${index}`, "commandExecution", {
        command: `command ${index}`,
        state: index === 0 ? "streaming" : "completed",
      }),
    ), "inProgress")]);

    expect(rows.filter((row) => row.kind === "segment").map((row) => (
      row.segmentTurnState
    ))).toEqual(["inProgress", "inProgress"]);
  });

  it("keeps a generated-image row key when its agent reply arrives", () => {
    const before = buildConversationTimelineRows([turn([
      item("image-1", "imageGeneration", { savedPath: "/generated/image.png" }),
    ], "inProgress")]);
    const after = buildConversationTimelineRows([turn([
      item("image-1", "imageGeneration", { savedPath: "/generated/image.png" }),
      item("agent-1", "agentMessage", { text: "![image](image.png)" }),
    ], "inProgress")]);

    expect(before[0]?.key).toBe("segment:turn-1:image-1");
    expect(after[0]?.key).toBe(before[0]?.key);
  });

  it("gives projected rows unique identities when source item ids collide", () => {
    const rows = buildConversationTimelineRows([turn([
      item("agent-1", "agentMessage", { text: "first" }),
      item("agent-1", "agentMessage", { text: "second" }),
    ])]);
    const keys = rows.map((row) => row.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([
      "segment:turn-1:agent-1",
      "segment:turn-1:agent-1:occurrence-2",
      "footer:turn-1",
    ]);
  });
});
