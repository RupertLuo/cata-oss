import { describe, expect, it } from "vitest";

import {
  decodeHomeConversationEntry,
  decodeHomeConversationList,
  decodeHomeConversationStart,
  decodeHomeTurnStart,
} from "./contracts";

const item = {
  id: "item-1",
  kind: "userMessage",
  state: "completed",
  text: "问题",
  terminalInteractionCount: 0,
};

const input = {
  clientRequestId: "request-1",
  attachments: [],
};

const turn = {
  id: "turn-1",
  state: "completed",
  items: [item],
  input,
  startedAt: 10,
  completedAt: 20,
  durationMs: 10,
};

const thread = {
  id: "home-1",
  name: null,
  preview: "问题",
  ephemeral: false,
  modelProvider: "catalyst",
  model: "deepseek/deepseek-v4-pro",
  cwd: "/workspace",
  threadSource: "catalyst:selected-channel:home",
  turns: [turn],
};

const entry = { thread, createdAtMs: 10, updatedAtMs: 20 };

const startedTurn = {
  clientRequestId: "request-1",
  threadId: "home-1",
  turnId: "turn-2",
  presentation: { visibleSkills: [], selectedSkills: [] },
  input,
};

describe("Selected Channel Home contracts", () => {
  it("accepts exact bounded list, entry, and first-turn resources", () => {
    expect(decodeHomeConversationEntry(entry)).toEqual(entry);
    expect(decodeHomeConversationList({ data: [entry], selectedThreadId: "home-1" }))
      .toEqual({ data: [entry], selectedThreadId: "home-1" });
    expect(decodeHomeTurnStart(startedTurn)).toEqual(startedTurn);
    expect(decodeHomeConversationStart({ conversation: entry, turn: startedTurn }))
      .toEqual({ conversation: entry, turn: startedTurn });
  });

  it("rejects unknown fields at every decoded resource boundary", () => {
    const invalid = [
      { data: [entry], selectedThreadId: "home-1", secret: true },
      { data: [{ ...entry, secret: true }], selectedThreadId: "home-1" },
      {
        data: [{ ...entry, thread: { ...thread, secret: true } }],
        selectedThreadId: "home-1",
      },
      {
        data: [{
          ...entry,
          thread: { ...thread, turns: [{ ...turn, secret: true }] },
        }],
        selectedThreadId: "home-1",
      },
      {
        data: [{
          ...entry,
          thread: {
            ...thread,
            turns: [{ ...turn, items: [{ ...item, secret: true }] }],
          },
        }],
        selectedThreadId: "home-1",
      },
      { ...startedTurn, presentation: { ...startedTurn.presentation, secret: true } },
      { ...startedTurn, input: { ...input, secret: true } },
    ];
    for (const value of invalid.slice(0, 5)) {
      expect(() => decodeHomeConversationList(value)).toThrow();
    }
    for (const value of invalid.slice(5)) {
      expect(() => decodeHomeTurnStart(value)).toThrow();
    }
    const { input: _input, ...missingInput } = startedTurn;
    expect(() => decodeHomeTurnStart(missingInput)).toThrow();
  });

  it("rejects duplicate IDs, foreign Home identity, and invalid selections", () => {
    const duplicateTurn = { ...thread, turns: [turn, turn] };
    const duplicateItem = {
      ...thread,
      turns: [{ ...turn, items: [item, item] }],
    };
    const invalid = [
      { data: [entry, entry], selectedThreadId: "home-1" },
      { data: [{ ...entry, thread: duplicateTurn }], selectedThreadId: "home-1" },
      { data: [{ ...entry, thread: duplicateItem }], selectedThreadId: "home-1" },
      {
        data: [{
          ...entry,
          thread: { ...thread, threadSource: "catalyst:standard" },
        }],
        selectedThreadId: "home-1",
      },
      {
        data: [{ ...entry, thread: { ...thread, ephemeral: true } }],
        selectedThreadId: "home-1",
      },
      { data: [entry], selectedThreadId: "missing" },
    ];
    for (const value of invalid) {
      expect(() => decodeHomeConversationList(value)).toThrow();
    }
  });

  it("rejects unsafe times, reversed entry times, and mismatched turn identities", () => {
    const invalidEntries = [
      { ...entry, createdAtMs: -1 },
      { ...entry, updatedAtMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...entry, createdAtMs: 21, updatedAtMs: 20 },
      {
        ...entry,
        thread: { ...thread, turns: [{ ...turn, completedAt: 9 }] },
      },
    ];
    for (const value of invalidEntries) {
      expect(() => decodeHomeConversationEntry(value)).toThrow();
    }
    expect(() => decodeHomeConversationStart({
      conversation: entry,
      turn: { ...startedTurn, threadId: "other" },
    })).toThrow();
    expect(() => decodeHomeTurnStart({
      ...startedTurn,
      input: { ...input, clientRequestId: "other" },
    })).toThrow();
  });
});
