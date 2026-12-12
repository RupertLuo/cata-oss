import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../local-backend/contracts";
import { reconcileThreadResource } from "./thread-reconcile";

describe("reconcileThreadResource", () => {
  // Regression: a final-reply-only seed or misordered live projection must converge
  // to complete, settled history. Synthetic items; no Runtime or customer data.
  it.each(["final-only", "final-first"])(
    "restores completed history order after a %s projection",
    (seed) => {
      const incoming: ThreadResource = {
        id: "thread-1", name: null, preview: "done", ephemeral: false,
        modelProvider: "catalyst", cwd: "/workspace",
        turns: [{
          id: "turn-1", state: "completed",
          items: [
            { id: "user-1", kind: "userMessage", state: "completed", text: "inspect" },
            { id: "tool-1", kind: "webSearch", state: "completed" },
            { id: "answer-1", kind: "agentMessage", state: "completed", text: "done" },
          ],
        }],
      };
      const turn = incoming.turns[0];
      const previous: ThreadResource = {
        ...incoming,
        turns: [{ ...turn, items: [
          turn.items[2],
          ...(seed === "final-first" ? turn.items.slice(0, 2) : []),
        ] }],
      };

      const reconciled = reconcileThreadResource(previous, incoming);

      expect(reconciled.turns[0].items.map((item) => item.id)).toEqual([
        "user-1", "tool-1", "answer-1",
      ]);
      expect(reconcileThreadResource(reconciled, incoming)).toBe(reconciled);
    },
  );

  it.each([
    "catalyst:quickstart:industry-report",
    "catalyst:ppt-pro",
    "catalyst:meeting:meeting-summary",
  ])("preserves origin through a sparse history read: %s", (threadSource) => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "before", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace", turns: [], threadSource,
    };
    const incoming = { ...previous, preview: "after", threadSource: undefined };
    expect(reconcileThreadResource(previous, incoming).threadSource).toBe(threadSource);
    expect(reconcileThreadResource(previous, { ...incoming, threadSource: "catalyst:standard" }).threadSource)
      .toBe("catalyst:standard");
    expect(reconcileThreadResource(previous, { ...incoming, id: "other" }).threadSource)
      .toBeUndefined();
  });

  it("preserves a known reasoning effort when a sparse snapshot omits it", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "before", ephemeral: false,
      modelProvider: "catalyst", reasoningEffort: "xhigh", cwd: "/workspace", turns: [],
    };
    const incoming: ThreadResource = {
      ...previous,
      preview: "after",
      reasoningEffort: undefined,
    };

    expect(reconcileThreadResource(previous, incoming)).toMatchObject({
      preview: "after",
      reasoningEffort: "xhigh",
    });
  });

  it("accepts a newer persisted update time when the sparse thread is otherwise unchanged", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "same", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace", updatedAt: 100, turns: [],
    };
    const incoming: ThreadResource = { ...previous, updatedAt: 200 };

    expect(reconcileThreadResource(previous, incoming)).toBe(incoming);
  });

  it("accepts changed recency when the sparse thread is otherwise unchanged", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "same", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace", recencyAt: 100, turns: [],
    };
    const incoming: ThreadResource = { ...previous, recencyAt: 200 };

    expect(reconcileThreadResource(previous, incoming)).toBe(incoming);
  });

  it("returns the authoritative snapshot unchanged when no local process items need merging", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "before", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace", turns: [],
    };
    const incoming: ThreadResource = {
      ...previous,
      preview: "after",
    };

    expect(reconcileThreadResource(previous, incoming)).toBe(incoming);
  });

  it("keeps already projected reasoning and tools when an interrupted snapshot omits them", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "working", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [
          {
            id: "reasoning-1", kind: "reasoning", state: "streaming",
            reasoningContent: ["visible reasoning"],
          },
          {
            id: "command-1", kind: "commandExecution", state: "streaming",
            command: "curl example.test",
          },
        ],
      }],
    };
    const interrupted: ThreadResource = {
      ...previous,
      turns: [{ id: "turn-1", state: "interrupted", items: [] }],
    };

    const reconciled = reconcileThreadResource(previous, interrupted);

    expect(reconciled.turns[0]?.state).toBe("interrupted");
    expect(reconciled.turns[0]?.items).toEqual(previous.turns[0]?.items);
  });

  it("keeps already projected reasoning and tools when a completed snapshot omits them", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "working", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [
          { id: "user-1", kind: "userMessage", state: "completed", text: "inspect" },
          {
            id: "reasoning-1", kind: "reasoning", state: "completed",
            reasoningContent: ["visible reasoning"],
          },
          {
            id: "command-1", kind: "commandExecution", state: "completed",
            command: "Get-Location", output: "/workspace",
          },
        ],
      }],
    };
    const completed: ThreadResource = {
      ...previous,
      turns: [{
        id: "turn-1", state: "completed",
        items: [
          { id: "user-1", kind: "userMessage", state: "completed", text: "inspect" },
          { id: "answer-1", kind: "agentMessage", state: "completed", text: "done" },
        ],
      }],
    };

    const reconciled = reconcileThreadResource(previous, completed);

    expect(reconciled.turns[0]?.items.map((item) => item.id)).toEqual([
      "user-1", "reasoning-1", "command-1", "answer-1",
    ]);
  });

  it("uses completed snapshot data for a matching process item without duplicating it", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "working", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [{
          id: "command-1", kind: "commandExecution", state: "streaming",
          command: "Get-Location", output: "partial",
        }],
      }],
    };
    const completed: ThreadResource = {
      ...previous,
      turns: [{
        id: "turn-1", state: "completed",
        items: [{
          id: "command-1", kind: "commandExecution", state: "completed",
          command: "Get-Location", output: "/workspace", exitCode: 0,
        }],
      }],
    };

    expect(reconcileThreadResource(previous, completed).turns[0]?.items).toEqual(
      completed.turns[0]?.items,
    );
  });

  it("keeps earlier replies and tools when an in-progress snapshot only contains newer activity", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "working", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [
          { id: "agent-1", kind: "agentMessage", state: "completed", text: "先搜索资料。" },
          { id: "command-1", kind: "commandExecution", state: "completed", command: "Get-Location" },
        ],
      }],
    };
    const sparse: ThreadResource = {
      ...previous,
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [{
          id: "search-1", kind: "webSearch", state: "completed",
          webSearchQueries: ["市场资料"],
        }],
      }],
    };

    expect(reconcileThreadResource(previous, sparse).turns[0]?.items.map((item) => item.id)).toEqual([
      "agent-1",
      "command-1",
      "search-1",
    ]);
  });

  it("keeps earlier agent narration when the terminal snapshot only includes the final reply", () => {
    const previous: ThreadResource = {
      id: "thread-1", name: null, preview: "working", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "inProgress",
        items: [{
          id: "agent-1", kind: "agentMessage", state: "completed", text: "先搜索资料。",
        }],
      }],
    };
    const completed: ThreadResource = {
      ...previous,
      turns: [{
        id: "turn-1", state: "completed",
        items: [{
          id: "agent-2", kind: "agentMessage", state: "completed", text: "资料整理完成。",
        }],
      }],
    };

    expect(reconcileThreadResource(previous, completed).turns[0]?.items.map((item) => item.id)).toEqual([
      "agent-1",
      "agent-2",
    ]);
  });
});
