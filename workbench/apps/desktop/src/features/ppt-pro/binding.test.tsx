// Boundary: PPT Pro Renderer binding tests; Local Backend remains the feature-policy authority.

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { PptProStartRequest } from "../../local-backend/ppt-pro/contracts";
import type { PptProCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { usePptProBinding } from "./binding";

describe("usePptProBinding", () => {
  it("uses Local Backend capability as the availability authority", async () => {
    const runtime = readyRuntime({
      readPptProCapability: vi.fn(async () => ({ available: true as const })),
    });
    const { result } = renderHook(() => usePptProBinding(runtime.store, runtime.commands));

    await waitFor(() => expect(result.current.state.available).toBe(true));
    expect(runtime.commands.readPptProCapability).toHaveBeenCalledOnce();
  });

  it("refreshes capability when Local Backend becomes ready or its service instance changes", async () => {
    const readPptProCapability = vi.fn()
      .mockResolvedValueOnce({ available: true as const })
      .mockResolvedValueOnce({ available: false as const, reason: "localBackendUnavailable" as const });
    const runtime = readyRuntime({ readPptProCapability });
    runtime.store.setState({ rootState: "booting", serviceInstanceId: "service-old" });
    const { result } = renderHook(() => usePptProBinding(runtime.store, runtime.commands));

    expect(readPptProCapability).not.toHaveBeenCalled();
    act(() => runtime.store.setState({ rootState: "ready" }));
    await waitFor(() => expect(result.current.state.available).toBe(true));

    act(() => runtime.store.setState({ serviceInstanceId: "service-new" }));
    await waitFor(() => expect(result.current.state.capability).toEqual({
      available: false,
      reason: "localBackendUnavailable",
    }));
    expect(readPptProCapability).toHaveBeenCalledTimes(2);
  });

  it("refreshes capability when provider credentials become verified", async () => {
    const readPptProCapability = vi.fn()
      .mockResolvedValueOnce({ available: false as const, reason: "modelUnavailable" as const })
      .mockResolvedValueOnce({ available: true as const });
    const runtime = readyRuntime({ readPptProCapability });
    runtime.store.setState({
      providerCatalog: {
        defaultModel: "deepseek/deepseek-flash",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: false,
          credentialStatus: "missing",
          models: [{ id: "deepseek/deepseek-flash", displayName: "DeepSeek-V4.1-Flash", reserved: false }],
        }],
        searchServices: [],
      },
    });
    const { result } = renderHook(() => usePptProBinding(runtime.store, runtime.commands));

    await waitFor(() => expect(result.current.state.capability).toEqual({
      available: false,
      reason: "modelUnavailable",
    }));

    act(() => runtime.store.setState({
      providerCatalog: {
        defaultModel: "deepseek/deepseek-flash",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified",
          models: [{ id: "deepseek/deepseek-flash", displayName: "DeepSeek-V4.1-Flash", reserved: false }],
        }],
        searchServices: [],
      },
    }));
    await waitFor(() => expect(result.current.state.available).toBe(true));
    expect(readPptProCapability).toHaveBeenCalledTimes(2);
  });

  it("fences stale capability responses after an account epoch change", async () => {
    const first = deferred<{ available: true }>();
    const second = deferred<{ available: false; reason: "accountRequired" }>();
    const readPptProCapability = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const runtime = readyRuntime({ readPptProCapability });
    runtime.store.setState({
      account: activeAccount("user-old"),
      serviceInstanceId: "service-1",
    });
    const { result } = renderHook(() => usePptProBinding(runtime.store, runtime.commands));
    await waitFor(() => expect(readPptProCapability).toHaveBeenCalledOnce());

    act(() => runtime.store.setState({ account: activeAccount("user-new") }));
    await waitFor(() => expect(readPptProCapability).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.resolve({ available: false, reason: "accountRequired" });
      await second.promise;
    });
    await waitFor(() => expect(result.current.state.capability).toEqual({
      available: false,
      reason: "accountRequired",
    }));

    await act(async () => {
      first.resolve({ available: true });
      await first.promise;
    });
    expect(result.current.state.available).toBe(false);
    expect(result.current.state.capability).toEqual({
      available: false,
      reason: "accountRequired",
    });
  });

  it("starts through the dedicated Local Backend API and opens only the accepted thread", async () => {
    const order: string[] = [];
    const startPptProConversation = vi.fn(async () => {
      order.push("start");
      return { threadId: "thread-ppt", turnId: "turn-ppt" };
    });
    const openThread = vi.fn(async () => {
      order.push("hydrate");
      return pptThread();
    });
    const openConversation = vi.fn(() => { order.push("open"); });
    const runtime = readyRuntime({ openThread, startPptProConversation });
    const { result } = renderHook(() =>
      usePptProBinding(runtime.store, runtime.commands, openConversation));

    const options = { model: "deepseek/deepseek-v4-pro", reasoningEffort: "max" as const };
    await result.current.actions.startConversation(request(), options);

    expect(startPptProConversation).toHaveBeenCalledWith({ intake: request(), ...options });
    expect(openThread).toHaveBeenCalledWith("thread-ppt");
    expect(openConversation).toHaveBeenCalledWith("thread-ppt");
    expect(order).toEqual(["start", "hydrate", "open"]);
  });

  it("keeps the intake active when Local Backend rejects the start", async () => {
    const openConversation = vi.fn();
    const runtime = readyRuntime({
      startPptProConversation: vi.fn(async () => { throw new Error("rejected"); }),
    });
    const { result } = renderHook(() =>
      usePptProBinding(runtime.store, runtime.commands, openConversation));

    await expect(result.current.actions.startConversation(request())).rejects.toThrow("rejected");
    expect(openConversation).not.toHaveBeenCalled();
  });

  it("treats a post-commit thread hydration race as recoverable", async () => {
    const startPptProConversation = vi.fn(async () => ({
      threadId: "thread-ppt",
      turnId: "turn-ppt",
    }));
    const openThread = vi.fn()
      .mockRejectedValueOnce(new Error("fresh rollout is temporarily empty"))
      .mockResolvedValueOnce(pptThread());
    const openConversation = vi.fn();
    const runtime = readyRuntime({ openThread, startPptProConversation });
    const { result } = renderHook(() =>
      usePptProBinding(runtime.store, runtime.commands, openConversation));

    await expect(result.current.actions.startConversation(request())).resolves.toBeUndefined();

    expect(startPptProConversation).toHaveBeenCalledOnce();
    expect(openThread).toHaveBeenCalledTimes(2);
    expect(openThread).toHaveBeenCalledWith("thread-ppt");
    expect(openConversation).toHaveBeenCalledWith("thread-ppt");
  });

  it("does not roll back an accepted task when bounded hydration stays unavailable", async () => {
    const startPptProConversation = vi.fn(async () => ({
      threadId: "thread-ppt",
      turnId: "turn-ppt",
    }));
    const openThread = vi.fn(async () => {
      throw new Error("thread remains temporarily unreadable");
    });
    const openConversation = vi.fn();
    const runtime = readyRuntime({ openThread, startPptProConversation });
    const { result } = renderHook(() =>
      usePptProBinding(runtime.store, runtime.commands, openConversation));

    await expect(result.current.actions.startConversation(request())).resolves.toBeUndefined();

    expect(startPptProConversation).toHaveBeenCalledOnce();
    expect(openThread).toHaveBeenCalledTimes(2);
    expect(openConversation).toHaveBeenCalledWith("thread-ppt");
  });
});

function readyRuntime(overrides: Partial<PptProCommandPort>) {
  const store = createWorkbenchStore();
  store.setState({ rootState: "ready" });
  const commands = {
    importPptProTemplate: vi.fn(),
    listPptProTemplates: vi.fn(async () => []),
    openThread: vi.fn(async () => pptThread()),
    readPptProCapability: vi.fn(async () => ({ available: true as const })),
    recompilePptProTemplate: vi.fn(),
    removePptProTemplate: vi.fn(async () => undefined),
    selectThread: vi.fn(),
    startPptProConversation: vi.fn(async () => ({
      threadId: "thread-ppt",
      turnId: "turn-ppt",
    })),
    ...overrides,
  } as PptProCommandPort;
  return { commands, store };
}

function activeAccount(id: string) {
  return {
    authenticated: true,
    access: "active" as const,
    capabilities: [],
    user: { id, email: `${id}@example.com`, name: id, role: "user" },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function pptThread() {
  return {
    id: "thread-ppt",
    name: null,
    preview: "",
    ephemeral: false,
    modelProvider: "catalyst",
    model: "openai/gpt-5.6-sol",
    cwd: "/tmp/ppt-pro",
    threadSource: "catalyst:ppt-pro",
    turns: [],
  };
}

function request(): PptProStartRequest {
  return {
    mode: "create",
    scenario: "investmentCommittee",
    focuses: ["competitiveLandscape"],
    pages: { type: "adaptive" },
    template: { type: "smartDesign", surface: "auto" },
    referenceFileIds: [],
    otherRequirements: "突出投资结论",
  };
}
