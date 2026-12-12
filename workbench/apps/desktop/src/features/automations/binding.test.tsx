import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AppFailure } from "../../local-backend/app-failure";
import type { AutomationDraft } from "../../local-backend/contracts";
import type { AutomationCommandPort } from "../../state/commands/ports";
import {
  createWorkbenchStore,
  initialAutomationSlice,
} from "../../state/workbench-store";
import { useAutomationsBinding } from "./binding";

describe("useAutomationsBinding", () => {
  it("projects automation state and derives the default draft from current authority", () => {
    const runtime = readyRuntime({}, {
      activeThreadId: "thread-1",
      automation: {
        ...initialAutomationSlice,
        failure: testFailure("automation_failed"),
        order: ["automation-1"],
      },
      account: {
        accountEpoch: 4,
        accountId: "account-1",
        authenticated: true,
        access: "active",
        capabilities: [],
      },
      serviceInstanceId: "service-1",
      threads: {
        "thread-1": {
          id: "thread-1",
          cwd: "/workspace/alpha",
          ephemeral: false,
          modelProvider: "catalyst",
          name: null,
          preview: "",
          turns: [],
        },
      },
    });
    const { result } = renderHook(() =>
      useAutomationsBinding(runtime.store, runtime.commands));

    expect(result.current.state).toMatchObject({
      failure: { code: "automation_failed" },
      order: ["automation-1"],
      authorityKey: ["service-1", "4", "account-1"].join("\0"),
      defaultDraft: {
        name: "新自动化",
        workspace: "/workspace/alpha",
        permissionProfileId: ":read-only",
      },
    });
  });

  it("forwards every automation action without reproducing command authority", async () => {
    const commands = {
      cancelAutomation: vi.fn(async () => undefined),
      createAutomation: vi.fn(async () => undefined),
      deleteAutomation: vi.fn(async () => undefined),
      loadAutomationRuns: vi.fn(async () => undefined),
      loadMoreAutomations: vi.fn(async () => undefined),
      loadMoreAutomationRuns: vi.fn(async () => undefined),
      pauseAutomation: vi.fn(async () => undefined),
      refreshAutomations: vi.fn(async () => undefined),
      resumeAutomation: vi.fn(async () => undefined),
      runAutomation: vi.fn(async () => undefined),
      updateAutomation: vi.fn(async () => undefined),
    };
    const runtime = readyRuntime(commands);
    const { result } = renderHook(() =>
      useAutomationsBinding(runtime.store, runtime.commands));
    const draft = automationDraft();

    await result.current.actions.cancel("run-1", "automation-1");
    await result.current.actions.create(draft);
    await result.current.actions.delete("automation-2", 2);
    await result.current.actions.loadHistory("automation-3");
    await result.current.actions.loadMore();
    await result.current.actions.loadMoreRuns("automation-3");
    await result.current.actions.pause("automation-4", 4);
    await result.current.actions.refresh();
    await result.current.actions.resume("automation-5", 5);
    await result.current.actions.run("automation-6");
    await result.current.actions.update("automation-7", 7, draft);

    expect(commands.cancelAutomation).toHaveBeenCalledWith("run-1", "automation-1");
    expect(commands.createAutomation).toHaveBeenCalledWith(draft);
    expect(commands.deleteAutomation).toHaveBeenCalledWith("automation-2", 2);
    expect(commands.loadAutomationRuns).toHaveBeenCalledWith("automation-3");
    expect(commands.loadMoreAutomations).toHaveBeenCalledOnce();
    expect(commands.loadMoreAutomationRuns).toHaveBeenCalledWith("automation-3");
    expect(commands.pauseAutomation).toHaveBeenCalledWith("automation-4", 4);
    expect(commands.refreshAutomations).toHaveBeenCalledOnce();
    expect(commands.resumeAutomation).toHaveBeenCalledWith("automation-5", 5);
    expect(commands.runAutomation).toHaveBeenCalledWith("automation-6");
    expect(commands.updateAutomation).toHaveBeenCalledWith(
      "automation-7",
      7,
      draft,
    );
  });
});

function testFailure(code: string): AppFailure {
  return {
    status: null,
    code,
    message: `${code} message`,
    action: null,
    retryable: null,
    diagnostic: null,
  };
}

function readyRuntime(
  commands: Record<string, unknown>,
  state: Record<string, unknown> = {},
) {
  const store = createWorkbenchStore();
  store.setState(state);
  return { commands: commands as unknown as AutomationCommandPort, store };
}

function automationDraft(): AutomationDraft {
  return {
    name: "Daily",
    workspace: "/workspace",
    prompt: "Run",
    model: { providerId: "deepseek", modelId: "deepseek/model" },
    permissionProfileId: ":read-only",
    privateSkills: [],
    timeoutSeconds: 600,
    overlapPolicy: "skip",
    maxConcurrency: 1,
    failurePolicy: { kind: "stop" },
    schedule: { kind: "once", at: "2026-08-03T00:00:00Z" },
  };
}
