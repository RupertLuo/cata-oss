import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-client";
import type { ConversationCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useConversationBinding } from "./binding";
import type { PptProTemplate } from "../../local-backend/ppt-pro/contracts";

describe("useConversationBinding", () => {
  it("routes chat template import and retry through the existing PPT Pro command port", async () => {
    const template: PptProTemplate = { id: "imported", kind: "personal", displayName: "Research", sourceSha256: "a".repeat(64), sizeBytes: 200, status: "compiling", availableRoles: [] };
    const importPptProTemplate = vi.fn(async () => template);
    const recompilePptProTemplate = vi.fn(async () => template);
    const runtime = readyRuntime({ importPptProTemplate, recompilePptProTemplate });
    const { result } = renderHook(() => useConversationBinding(runtime.store, runtime.commands));
    const request = { fileId: "owned-template", displayName: "Research" };
    await result.current.actions.importPptTemplate!(request);
    await result.current.actions.recompilePptTemplate!("imported");
    expect(importPptProTemplate).toHaveBeenCalledExactlyOnceWith(request);
    expect(recompilePptProTemplate).toHaveBeenCalledExactlyOnceWith("imported");
  });

  it("starts a draft thread before sending its first turn", async () => {
    const startThread = vi.fn(async () => thread("thread-new"));
    const startTurn = vi.fn(async () => undefined);
    const runtime = readyRuntime({ startThread, startTurn });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    expect(result.current.state.draft).toBe(true);
    await act(async () => result.current.actions.send(input("first prompt")));

    expect(startThread).toHaveBeenCalledWith(expect.objectContaining({
      initialPlacement: { type: "temporary" },
      model: "deepseek/deepseek-v4-pro",
    }), { activate: true });
    expect(startTurn).toHaveBeenCalledWith("thread-new", expect.objectContaining({
      prompt: "first prompt",
    }));
    expect(result.current.state.draft).toBe(false);
  });

  it("keeps the draft session active until the first turn is accepted", async () => {
    let accept!: () => void;
    const startTurn = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
    const runtime = readyRuntime({ startThread: vi.fn(async () => thread("thread-new")), startTurn });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.actions.send(input("first prompt"));
      await Promise.resolve();
    });
    expect(result.current.state.draft).toBe(true);
    expect(startTurn).toHaveBeenCalledOnce();

    await act(async () => {
      accept();
      await pending;
    });
    expect(result.current.state.draft).toBe(false);
  });

  it("does not let a stale draft submission leave a newly opened task", async () => {
    let accept!: () => void;
    const startTurn = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
    const runtime = readyRuntime({ startThread: vi.fn(async () => thread("thread-new")), startTurn });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.actions.send(input("old prompt"));
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.actions.newThread());
    expect(result.current.state.draft).toBe(true);

    await act(async () => {
      accept();
      await pending;
    });
    expect(result.current.state.draft).toBe(true);
  });

  it("steers a running turn and falls back only for turn_no_active", async () => {
    const fallbackStart = vi.fn(async () => undefined);
    const fallbackRuntime = readyRuntime({
      startTurn: fallbackStart,
      steerTurn: vi.fn(async () => {
        throw new LocalApiError(409, {
          code: "turn_no_active",
          message: "completed",
        });
      }),
    }, activeThread());
    const fallback = renderHook(() =>
      useConversationBinding(fallbackRuntime.store, fallbackRuntime.commands));

    await act(async () => fallback.result.current.actions.send(input("preserved")));
    expect(fallbackStart).toHaveBeenCalledWith("thread-1", expect.objectContaining({
      prompt: "preserved",
    }));

    const otherFailure = new LocalApiError(409, {
      code: "turn_conflict",
      message: "conflict",
    });
    const rejectedStart = vi.fn();
    const rejectedRuntime = readyRuntime({
      startTurn: rejectedStart,
      steerTurn: vi.fn(async () => {
        throw otherFailure;
      }),
    }, activeThread());
    const rejected = renderHook(() =>
      useConversationBinding(rejectedRuntime.store, rejectedRuntime.commands));

    await expect(
      act(async () => rejected.result.current.actions.send(input("do not fallback"))),
    ).rejects.toBe(otherFailure);
    expect(rejectedStart).not.toHaveBeenCalled();
  });

  it("rejects skills or attachments while steering", async () => {
    const steerTurn = vi.fn();
    const runtime = readyRuntime({ steerTurn }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    await expect(act(async () => result.current.actions.send({
      ...input("unsupported"),
      skills: [{ id: "report", version: "1" }],
    }))).rejects.toMatchObject({ code: "turn_steer_attachments_unsupported" });
    expect(steerTurn).not.toHaveBeenCalled();
  });



  it("selects an existing thread before opening its authority", async () => {
    const order: string[] = [];
    const selectThread = vi.fn(() => order.push("select"));
    const openThread = vi.fn(async () => {
      order.push("open");
    });
    const runtime = readyRuntime({ openThread, selectThread }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    act(() => result.current.actions.selectThread("thread-existing"));
    await act(async () => Promise.resolve());

    expect(order).toEqual(["select", "open"]);
    expect(result.current.state.draft).toBe(false);
  });

  it("snapshots the QuickStart model instead of rereading the global default", async () => {
    const startThread = vi.fn(async () => thread("thread-quickstart"));
    const runtime = readyRuntime({ startThread }, {
      selectedModelId: "deepseek/deepseek-v4-flash-vision-exp",
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-flash-vision-exp",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "deepseek/deepseek-v4-flash-vision-exp",
              displayName: "Multimodal Flash",
              reserved: false,
            }],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "qwen/qwen3.8-max",
              displayName: "Multimodal Ultra",
              reserved: false,
            }],
          },
        ],
        searchServices: [],
      },
    });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    await act(async () => result.current.actions.launch(
      { type: "quickstart", launcherId: "industry-research-report" },
      {
        ...input("research"),
        modelId: "qwen/qwen3.8-max",
      },
    ));

    expect(startThread).toHaveBeenCalledWith(expect.objectContaining({
      model: "qwen/qwen3.8-max",
    }), { activate: true });
  });

  it("leaves the cold-start draft after a single existing-thread selection", async () => {
    const openThread = vi.fn(async () => undefined);
    const existing = thread("thread-existing");
    const runtime = readyRuntime({ openThread }, {
      activeThreadId: null,
      threads: { [existing.id]: existing },
      threadOrder: [existing.id],
    });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    act(() => result.current.actions.selectThread(existing.id));
    await act(async () => Promise.resolve());

    expect(result.current.state.activeThreadId).toBe(existing.id);
    expect(result.current.state.draft).toBe(false);
    expect(openThread).toHaveBeenCalledOnce();
  });

  it("observes an open rejection from the conversation selection binding", async () => {
    const openThread = vi.fn(async () => {
      throw new Error("read unavailable");
    });
    const runtime = readyRuntime({ openThread }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    act(() => result.current.actions.selectThread("thread-1"));
    await act(async () => Promise.resolve());

    expect(openThread).toHaveBeenCalledWith("thread-1");
  });

  it("persists reasoning effort immediately for an existing thread", async () => {
    const updateThreadReasoningEffort = vi.fn(async () => thread("thread-1"));
    const runtime = readyRuntime({ updateThreadReasoningEffort }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    await act(async () => result.current.actions.selectReasoningEffort("xhigh"));

    expect(updateThreadReasoningEffort).toHaveBeenCalledWith("thread-1", "xhigh");
  });

  it("persists reasoning effort for an explicitly addressed product thread", async () => {
    const updateThreadReasoningEffort = vi.fn(async () => thread("home-thread"));
    const runtime = readyRuntime({ updateThreadReasoningEffort }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    await act(async () => result.current.actions.selectThreadReasoningEffort(
      "home-thread",
      "xhigh",
    ));

    expect(updateThreadReasoningEffort).toHaveBeenCalledWith("home-thread", "xhigh");
  });

  it("updates an existing thread model with its resolved effort", async () => {
    const updateThreadModel = vi.fn(async () => thread("thread-1"));
    const runtime = readyRuntime({ updateThreadModel }, activeThread());
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    await act(async () => result.current.actions.selectModel(
      "deepseek/deepseek-v4-pro",
      "xhigh",
    ));

    expect(updateThreadModel).toHaveBeenCalledWith(
      "thread-1",
      "deepseek/deepseek-v4-pro",
      "xhigh",
    );
  });

  it("resets an explicit new task to the preferred ordinary model", () => {
    const order: string[] = [];
    let runtime!: ReturnType<typeof readyRuntime>;
    runtime = readyRuntime({
      selectDefaultModel: vi.fn(() => {
        order.push("model");
        runtime.store.setState({ selectedModelId: "qwen/qwen3.7-plus" });
      }),
      setDraftPlacement: vi.fn(() => order.push("placement")),
    }, {
      ...activeThread(),
      providerCatalog: {
        defaultModel: "qwen/qwen3.7-plus",
        modelProviders: [
          {
            id: "deepseek",
            displayName: "DeepSeek",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "deepseek/deepseek-v4-pro",
              displayName: "DeepSeek V4 Pro",
              reserved: false,
            }],
          },
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified",
            models: [{
              id: "qwen/qwen3.7-plus",
              displayName: "Qwen3.7 Plus",
              reserved: false,
            }],
          },
        ],
        searchServices: [],
      },
    });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    act(() => result.current.actions.newThread());

    expect(order).toEqual(["model", "placement"]);
    expect(result.current.state.selectedModelId).toBe("qwen/qwen3.7-plus");
    expect(result.current.state.draft).toBe(true);
  });

  it("dismisses an owned conversation failure when opening a new task", () => {
    let runtime!: ReturnType<typeof readyRuntime>;
    const failure = new LocalApiError(409, {
      code: "thread_archived",
      message: "The conversation is archived.",
    });
    runtime = readyRuntime({
      dismissConversationFailure: vi.fn(() => {
        runtime.store.setState({ failure: null });
      }),
    }, {
      ...activeThread(),
      failure,
    });
    const { result } = renderHook(() =>
      useConversationBinding(runtime.store, runtime.commands));

    act(() => result.current.actions.newThread());

    expect(runtime.commands.dismissConversationFailure).toHaveBeenCalledOnce();
    expect(result.current.state.failure).toBeNull();
  });

  it("rerenders only when its owned conversation slice changes", () => {
    const runtime = readyRuntime({}, activeThread());
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useConversationBinding(runtime.store, runtime.commands);
    });

    act(() => runtime.store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));
    expect(renderCount).toBe(1);

    const failure = new LocalApiError(503, {
      code: "request_failed",
      message: "Request failed.",
    });
    act(() => runtime.store.setState({ failure }));
    expect(renderCount).toBe(2);
    expect(result.current.state.failure).toBe(failure);
  });
});

function input(prompt: string) {
  return {
    attachments: [],
    permissionMode: "ask" as const,
    prompt,
    reasoningEffort: "high" as const,
    skills: [],
  };
}

function readyRuntime(
  overrides: Record<string, unknown>,
  state: Record<string, unknown> = {},
) {
  const store = createWorkbenchStore();
  store.setState({
    rootState: "ready",
    catalogStatus: "ready",
    selectedModelId: "deepseek/deepseek-v4-pro",
    providerCatalog: {
      defaultModel: "deepseek/deepseek-v4-pro",
      modelProviders: [{
        id: "deepseek",
        displayName: "DeepSeek",
        selectable: true,
        credentialStatus: "verified",
        models: [{
          id: "deepseek/deepseek-v4-pro",
          displayName: "DeepSeek V4 Pro",
          reserved: false,
        }],
      }],
      searchServices: [],
    },
    ...state,
  });
  const startThread = (
    overrides.startThread as
      | ((request: unknown, options: { activate: boolean }) => Promise<ReturnType<typeof thread>>)
      | undefined
  ) ?? vi.fn(async () => thread("thread-new"));
  const selectThread = (
    overrides.selectThread as ((threadId: string) => unknown) | undefined
  ) ?? vi.fn();
  const commands = {
    dismissConversationFailure: vi.fn(),
    selectDefaultModel: vi.fn(),
    setDraftPlacement: vi.fn(),
    startTurn: vi.fn(async () => undefined),
    steerTurn: vi.fn(async () => undefined),
    ...overrides,
    selectThread: (threadId: string) => {
      store.setState({ activeThreadId: threadId });
      return selectThread(threadId);
    },
    startThread: async (request: unknown, options: { activate: boolean }) => {
      const created = await startThread(request, options);
      if (options.activate) store.setState({ activeThreadId: created.id });
      return created;
    },
  };
  return { commands: commands as unknown as ConversationCommandPort, store };
}

function activeThread() {
  return {
    activeThreadId: "thread-1",
    threads: {
      "thread-1": {
        ...thread("thread-1"),
        turns: [{ id: "turn-active", items: [], state: "inProgress" as const }],
      },
    },
    threadOrder: ["thread-1"],
  };
}

function thread(id: string) {
  return {
    id,
    name: null,
    preview: "",
    ephemeral: false,
    modelProvider: "catalyst" as const,
    model: "deepseek/deepseek-v4-pro",
    cwd: "/workspace",
    turns: [],
  };
}
