// Core regression: history rerun/rollback results and partial failure ownership.
// Fixture owner/isolation: this file owns local stores, mock clients and mutation coordinators.
// Trigger: changes to thread history owner.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/state/commands/ThreadHistoryCommands.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { describe, expect, it, vi } from "vitest";

import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { MutationCoordinator } from "./mutation-coordinator";
import { ThreadHistoryCommands } from "./ThreadHistoryCommands";

describe("ThreadHistoryCommands", () => {
  it("inherits the source placement when forking", async () => {
    const fork = {
      id: "thread-fork",
      name: null,
      preview: "fork",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "",
      turns: [],
    };
    const forkThread = vi.fn(async () => fork);
    const movePlacement = vi.fn(async () => ({
      threadId: fork.id,
      target: { type: "projectRoot" as const, projectId: "project-1" },
      revision: 1,
      updatedAt: 1,
    }));
    const store = createWorkbenchStore();
    store.setState({
      placements: {
        source: {
          threadId: "source",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 1,
          updatedAt: 1,
        },
      },
    });
    let sequence = 0;
    const requestId = (prefix: string) => `${prefix}-${++sequence}`;
    const commands = new ThreadHistoryCommands({
      client: { forkThread } as unknown as LocalApiClient,
      mutations: new MutationCoordinator(store, requestId),
      requestId,
      store,
    }, {
      movePlacement,
      readThread: vi.fn(),
      startTurn: vi.fn(),
      upsertThread: vi.fn(),
    });

    await commands.forkThread("source", "turn-1");

    expect(forkThread).toHaveBeenCalledWith(
      "source",
      { lastTurnId: "turn-1" },
      "thread-fork-1",
    );
    expect(movePlacement).toHaveBeenCalledWith(
      "thread-fork",
      { type: "projectRoot", projectId: "project-1" },
    );
  });

  it("does not upsert a fork that succeeds after authority invalidation", async () => {
    const pending = deferred<{
      id: string; name: null; preview: string; ephemeral: false;
      modelProvider: string; cwd: string; turns: [];
    }>();
    const store = createWorkbenchStore();
    const mutations = new MutationCoordinator(store, () => "fork-1");
    const upsertThread = vi.fn();
    const movePlacement = vi.fn();
    const commands = new ThreadHistoryCommands({
      client: { forkThread: vi.fn(() => pending.promise) } as unknown as LocalApiClient,
      mutations,
      requestId: () => "fork-1",
      store,
    }, {
      movePlacement,
      readThread: vi.fn(),
      startTurn: vi.fn(),
      upsertThread,
    });

    const request = commands.forkThread("source");
    mutations.invalidateAuthority();
    pending.resolve({
      id: "stale-fork", name: null, preview: "stale", ephemeral: false,
      modelProvider: "catalyst", cwd: "", turns: [],
    });
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(upsertThread).not.toHaveBeenCalled();
    expect(movePlacement).not.toHaveBeenCalled();
  });

  it("stops a rerun workflow when authority changes during the fork read", async () => {
    const source = {
      id: "source", name: null, preview: "source", ephemeral: false,
      modelProvider: "catalyst", cwd: "", turns: [{
        id: "turn-1", state: "completed" as const, items: [{
          id: "user-1", kind: "userMessage" as const,
          state: "completed" as const, text: "first",
        }],
      }],
    };
    const fork = { ...source, id: "fork", turns: [] };
    const pendingRead = deferred<typeof fork>();
    const rollbackThread = vi.fn();
    const startTurn = vi.fn();
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });
    const mutations = new MutationCoordinator(store, () => "request-1");
    const commands = new ThreadHistoryCommands({
      client: {
        forkThread: vi.fn(async () => fork),
        rollbackThread,
      } as unknown as LocalApiClient,
      mutations,
      requestId: () => "request-1",
      store,
    }, {
      movePlacement: vi.fn(),
      readThread: vi.fn(() => pendingRead.promise),
      startTurn,
      upsertThread: vi.fn(),
    });

    const request = commands.rerunFromMessage("source", "user-1");
    await vi.waitFor(() => expect(store.getState().historyRerunBySource.source?.phase)
      .toBe("reading"));
    mutations.invalidateAuthority();
    commands.invalidate();
    expect(store.getState().historyRerunBySource).toEqual({});
    pendingRead.resolve(fork);
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(rollbackThread).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("does not let an invalidated rerun release a newer same-source workflow", async () => {
    const source = {
      id: "source", name: null, preview: "source", ephemeral: false,
      modelProvider: "catalyst", cwd: "", turns: [{
        id: "turn-1", state: "completed" as const, items: [{
          id: "user-1", kind: "userMessage" as const,
          state: "completed" as const, text: "first",
        }],
      }],
    };
    const olderFork = { ...source, id: "older-fork", turns: [] };
    const newerFork = { ...source, id: "newer-fork", turns: [] };
    const olderRead = deferred<typeof olderFork>();
    const newerRead = deferred<typeof newerFork>();
    const store = createWorkbenchStore();
    store.setState({ threads: { source }, threadOrder: ["source"] });
    const mutations = new MutationCoordinator(store, () => "request-1");
    const commands = new ThreadHistoryCommands({
      client: {
        forkThread: vi.fn()
          .mockResolvedValueOnce(olderFork)
          .mockResolvedValueOnce(newerFork),
      } as unknown as LocalApiClient,
      mutations,
      requestId: () => "request-1",
      store,
    }, {
      movePlacement: vi.fn(),
      readThread: vi.fn()
        .mockReturnValueOnce(olderRead.promise)
        .mockReturnValueOnce(newerRead.promise),
      startTurn: vi.fn(),
      upsertThread: vi.fn(),
    });

    const oldOperation = commands.rerunFromMessage("source", "user-1");
    await vi.waitFor(() => expect(store.getState().historyRerunBySource.source?.phase)
      .toBe("reading"));
    mutations.invalidateAuthority();
    commands.invalidate();
    const newOperation = commands.rerunFromMessage("source", "user-1");
    await vi.waitFor(() => expect(store.getState().historyRerunBySource.source?.forkThreadId)
      .toBe("newer-fork"));
    olderRead.resolve(olderFork);
    await expect(oldOperation).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    await expect(commands.rerunFromMessage("source", "user-1"))
      .rejects.toMatchObject({ code: "history_rerun_in_progress" });
    expect(store.getState().historyRerunBySource.source?.failure).toBeUndefined();
    void newOperation;
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
