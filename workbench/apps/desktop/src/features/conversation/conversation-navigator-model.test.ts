import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import { conversationInstructions } from "./conversation-navigator-model";

describe("conversationInstructions", () => {
  it("returns only current-thread user instructions in chronological order", () => {
    const thread: ThreadResource = {
      id: "thread-1",
      name: null,
      preview: "second prompt",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [
        { id: "turn-1", state: "completed", items: [
          { id: "user-1", kind: "userMessage", state: "completed", text: "first prompt" },
          { id: "agent-1", kind: "agentMessage", state: "completed", text: "answer" },
        ] },
        { id: "turn-2", state: "completed", items: [
          { id: "user-2", kind: "userMessage", state: "completed", text: "second prompt" },
        ] },
      ],
    };

    expect(conversationInstructions(thread)).toEqual([
      { id: "user-1", sequence: 1, text: "first prompt" },
      { id: "user-2", sequence: 2, text: "second prompt" },
    ]);
  });

  it("keeps stable ascending ordinals for long histories", () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      id: `user-${index + 1}`,
      kind: "userMessage" as const,
      state: "completed" as const,
      text: `prompt ${index + 1}`,
    }));
    const instructions = conversationInstructions({
      id: "thread-100", name: null, preview: "prompt 100", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{ id: "turn-1", state: "completed", items }],
    });

    expect(instructions.slice(-5).map((instruction) => instruction.sequence))
      .toEqual([96, 97, 98, 99, 100]);
  });

  it("ignores blank user messages and handles an absent thread", () => {
    expect(conversationInstructions(undefined)).toEqual([]);
    expect(conversationInstructions({
      id: "thread-1", name: null, preview: "", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{ id: "turn-1", state: "completed", items: [
        { id: "user-empty", kind: "userMessage", state: "completed", text: "   " },
      ] }],
    })).toEqual([]);
  });
});
