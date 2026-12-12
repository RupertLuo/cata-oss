// Proves: the thread facade composes its lifecycle, turn, and history owners.
// Category: core regression. Trigger: thread facade composition/owner changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/state/commands/ThreadCommands.test.ts
// Fixtures: this test owns a fresh store and local command stubs.
// Does not prove: command behavior, Backend authority, or cross-process wiring.

import { describe, expect, it, vi } from "vitest";

import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { MutationCoordinator } from "./mutation-coordinator";
import { ThreadCommands } from "./ThreadCommands";
import { ThreadHistoryCommands } from "./ThreadHistoryCommands";
import { ThreadLifecycleCommands } from "./ThreadLifecycleCommands";
import { TurnCommands } from "./TurnCommands";

describe("ThreadCommands", () => {
  it("composes explicit lifecycle, turn, and history owners", () => {
    const store = createWorkbenchStore();
    const requestId = (prefix: string) => `${prefix}-1`;
    const commands = new ThreadCommands({
      client: {} as LocalApiClient,
      mutations: new MutationCoordinator(store, requestId),
      requestId,
      store,
    }, {
      acceptPlacementReadFailure: vi.fn(),
      acceptPlacementReadSuccess: vi.fn(),
      movePlacement: vi.fn(),
      projectIdForThread: vi.fn(() => null),
    });

    expect(commands.lifecycle).toBeInstanceOf(ThreadLifecycleCommands);
    expect(commands.turns).toBeInstanceOf(TurnCommands);
    expect(commands.history).toBeInstanceOf(ThreadHistoryCommands);
  });
});
