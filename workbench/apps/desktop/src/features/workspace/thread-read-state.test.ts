// Boundary: Renderer unit tests for local completion-read projection only.

import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import {
  markThreadCompletionRead,
  readThreadReadState,
  storeThreadReadState,
  unreadCompletedThreadIds,
} from "./thread-read-state";

const completedThread = (completedAt: number): ThreadResource => ({
  id: "thread-1",
  name: "研究任务",
  preview: "研究任务",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: "/tmp/work",
  turns: [{ id: "turn-1", state: "completed", completedAt, items: [] }],
});
describe("thread completion read state", () => {
  it("seeds existing completed Threads as read on first use", () => {
    const thread = completedThread(100);
    const state = readThreadReadState({ [thread.id]: thread }, "account-a", { getItem: () => null });

    expect(unreadCompletedThreadIds({ [thread.id]: thread }, state).size).toBe(0);
  });

  it("marks a later completion unread until the Thread is opened", () => {
    const first = completedThread(100);
    const state = readThreadReadState({ [first.id]: first }, "account-a", { getItem: () => null });
    const updated = completedThread(200);

    expect(unreadCompletedThreadIds({ [updated.id]: updated }, state)).toContain(updated.id);
    expect(unreadCompletedThreadIds(
      { [updated.id]: updated },
      markThreadCompletionRead(state, updated),
    ).size).toBe(0);
  });

  it("ignores running and failed Turns", () => {
    const thread: ThreadResource = {
      ...completedThread(100),
      turns: [
        { id: "running", state: "inProgress", startedAt: 200, items: [] },
        { id: "failed", state: "failed", completedAt: 300, items: [] },
      ],
    };
    const state = readThreadReadState({}, "account-a", { getItem: () => null });
    expect(unreadCompletedThreadIds({ [thread.id]: thread }, state).size).toBe(0);
  });

  it("does not expose account A read markers to account B", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    storeThreadReadState({
      initialized: true,
      readCompletedAtByThread: { "thread-a": 100 },
    }, "account-a", storage);

    expect(readThreadReadState({}, "account-b", storage).readCompletedAtByThread).toEqual({});
    expect(readThreadReadState({}, "account-a", storage).readCompletedAtByThread).toEqual({
      "thread-a": 100,
    });
  });
});
