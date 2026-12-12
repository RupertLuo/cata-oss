import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import {
  ConversationWorkspace,
  type ConversationWorkspaceActions,
} from "./ConversationWorkspace";
import type { ConversationDraftSnapshot } from "./conversation-drafts";
import { FollowUpQueueStore } from "./follow-up-queue-store";
import { useConversationWorkspace } from "./useConversationWorkspace";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const model = {
  modelId: "deepseek/deepseek-v4-pro",
  modelProvider: "catalyst" as const,
  displayName: "DeepSeek V4 Pro",
  providerId: "deepseek",
  providerDisplayName: "DeepSeek",
  supportedReasoningEfforts: ["high", "max"] as const,
  defaultReasoningEffort: "high" as const,
};

const pptProModel = {
  modelId: "openai/gpt-5.6-sol",
  modelProvider: "catalyst" as const,
  displayName: "GPT-5.6 Sol",
  providerId: "openai",
  providerDisplayName: "OpenAI",
};

function thread(id: string, text: string, running = false): ThreadResource {
  return {
    cwd: `/tmp/${id}`,
    ephemeral: false,
    id,
    model: model.modelId,
    modelProvider: "catalyst",
    name: id,
    preview: text,
    turns: [{
      id: `${id}-turn`,
      state: running ? "inProgress" : "completed",
      items: [{
        id: `${id}-item`,
        kind: "userMessage",
        state: "completed",
        text,
        terminalInteractionCount: 0,
      }],
    }],
  };
}

function actions(
  overrides: Partial<ConversationWorkspaceActions> = {},
): ConversationWorkspaceActions {
  return {
    onInterrupt: vi.fn(),
    onPrewarm: vi.fn(async () => undefined),
    onRespond: vi.fn(async () => undefined),
    onSend: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderWorkspace(
  selected: ThreadResource | undefined,
  workspaceActions: ConversationWorkspaceActions = actions(),
  threads: Record<string, ThreadResource> = {},
) {
  return render(
    <ConversationWorkspace
      actions={workspaceActions}
      active
      capabilities={[]}
      disabled={false}
      interactions={[]}
      models={[model]}
      permissionMode="ask"
      selectedModelId={model.modelId}
      thread={selected}
      threads={threads}
    />,
  );
}

describe("ConversationWorkspace", () => {
  it("reveals a manually sent message without following background history changes", async () => {
    const selected = thread("reading-history", "旧问题");
    const workspaceActions = actions();
    const { result, rerender } = renderHook(({ current }) => useConversationWorkspace({
      actions: workspaceActions,
      active: true,
      capabilities: [],
      disabled: false,
      interactions: [],
      models: [model],
      permissionMode: "ask",
      selectedModelId: model.modelId,
      thread: current,
      threads: { [current.id]: current },
    }), { initialProps: { current: selected } });
    const scrollToBottom = vi.fn();
    result.current.scroll.virtualScrollControllerRef.current = {
      scrollToBottom,
      scrollToOffset: vi.fn(),
    };
    const updated = structuredClone(selected);
    updated.turns[0].items.push({
      ...updated.turns[0].items[0],
      id: "background-result",
      kind: "agentMessage",
      text: "后台新增内容",
    });
    rerender({ current: updated });
    expect(scrollToBottom).not.toHaveBeenCalled();

    await act(async () => result.current.send("新的要求", [], [], "high", "ask"));
    expect(scrollToBottom).toHaveBeenCalledExactlyOnceWith("auto");
    expect(result.current.optimisticPrompt).toBe("新的要求");
    expect(workspaceActions.onSend).toHaveBeenCalledOnce();

    rerender({ current: { ...updated, turns: [{ ...updated.turns[0], state: "inProgress" }] } });
    scrollToBottom.mockClear();
    await act(async () => result.current.send("先排队", [], [], "high", "ask"));
    expect(scrollToBottom).not.toHaveBeenCalled();
    expect(result.current.followUps).toHaveLength(1);
  });

  it("keeps historical message actions hidden while the feature is closed", () => {
    const selected = thread("completed", "历史消息");
    renderWorkspace(selected, actions({
      onHistoricalRerun: vi.fn(async () => undefined),
    }), { [selected.id]: selected });

    expect(screen.queryByRole("button", { name: "编辑并重新执行" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "从此处重新执行" }))
      .not.toBeInTheDocument();
  });

  it("restores a failed guided follow-up and shows its exact diagnostic once", async () => {
    const selected = thread("running", "正在工作", true);
    const onGuideFollowUp = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "follow_up_guide_failed",
        message: "The follow-up could not guide the active turn.",
        action: "Retry guiding the restored follow-up.",
        diagnostic: {
          source: "local-core",
          rawCode: "TURN_GUIDE_REJECTED",
          rawMessage: "active turn guide channel closed before delivery",
          rawAction: null,
        },
      });
    });
    renderWorkspace(selected, actions({ onGuideFollowUp }), { [selected.id]: selected });
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "排队后引导" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：排队后引导" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "follow_up_guide_failed",
    ));
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("active turn guide channel closed before delivery");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByText("排队后引导")).toBeVisible();
  });

  it("localizes an exhausted automatic follow-up without the English action", async () => {
    const selected = thread("running", "正在工作", true);
    const onGuideFollowUp = vi.fn(async () => {
      throw new LocalApiError(402, {
        code: "points_exhausted",
        message: "Cata points are exhausted.",
        action: "Contact an administrator to adjust the balance or change the Plan.",
        retryable: false,
      });
    });
    renderWorkspace(selected, actions({ onGuideFollowUp }), { [selected.id]: selected });
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "余额耗尽后的后续" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：余额耗尽后的后续" }));

    expect(await screen.findByRole("alert"))
      .toHaveTextContent("当前账户的使用额度已用完。");
    expect(screen.queryByText(/Contact an administrator/)).not.toBeInTheDocument();
  });

  it("does not show a pending follow-up failure on another selected thread", async () => {
    let rejectGuide!: (error: unknown) => void;
    const onGuideFollowUp = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectGuide = reject;
    }));
    const selectedA = thread("thread-a", "A 正在工作", true);
    const selectedB = thread("thread-b", "B 的内容");
    const workspaceActions = actions({ onGuideFollowUp });
    const allThreads = { [selectedA.id]: selectedA, [selectedB.id]: selectedB };
    const view = renderWorkspace(selectedA, workspaceActions, allThreads);
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "A 的后续" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：A 的后续" }));
    await waitFor(() => expect(onGuideFollowUp).toHaveBeenCalledOnce());

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={selectedB}
        threads={allThreads}
      />,
    );
    await act(async () => {
      rejectGuide(new LocalApiError(409, {
        code: "thread_a_guide_failed",
        message: "Thread A guide failed.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "thread A is no longer selected", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.getByText("B 的内容")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("restores an older same-thread guide without replacing a newer guide result", async () => {
    let rejectFirstGuide!: (error: unknown) => void;
    const onGuideFollowUp = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectFirstGuide = reject;
      }))
      .mockResolvedValueOnce(undefined);
    const selected = thread("running", "正在工作", true);
    renderWorkspace(selected, actions({ onGuideFollowUp }), { [selected.id]: selected });
    const input = screen.getByRole("textbox", { name: "发送消息" });

    fireEvent.change(input, { target: { value: "较早的引导" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByRole("button", { name: "引导：较早的引导" });
    fireEvent.change(input, { target: { value: "较新的引导" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：较早的引导" }));
    fireEvent.click(await screen.findByRole("button", { name: "引导：较新的引导" }));
    await waitFor(() => expect(onGuideFollowUp).toHaveBeenCalledTimes(2));

    await act(async () => {
      rejectFirstGuide(new LocalApiError(409, {
        code: "older_guide_failed",
        message: "The older guide failed after the newer guide succeeded.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "older guide settled late", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "引导：较早的引导" }))
      .toBeInTheDocument();
  });

  it("restores an older auto-start draft after a newer same-thread guide succeeds", async () => {
    let rejectAutoStart!: (error: unknown) => void;
    const onStartFollowUp = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectAutoStart = reject;
    }));
    const onGuideFollowUp = vi.fn(async () => undefined);
    const workspaceActions = actions({ onStartFollowUp, onGuideFollowUp });
    const running = thread("same-thread", "正在工作", true);
    const completed = thread("same-thread", "工作完成", false);
    const view = renderWorkspace(running, workspaceActions, { [running.id]: running });
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "等待自动发送" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByRole("button", { name: "引导：等待自动发送" });

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={completed}
        threads={{ [completed.id]: completed }}
      />,
    );
    await waitFor(() => expect(onStartFollowUp).toHaveBeenCalledOnce());
    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={running}
        threads={{ [running.id]: running }}
      />,
    );
    const runningInput = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(runningInput, { target: { value: "较新的手动引导" } });
    fireEvent.submit(runningInput.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：较新的手动引导" }));
    await waitFor(() => expect(onGuideFollowUp).toHaveBeenCalledOnce());

    await act(async () => {
      rejectAutoStart(new LocalApiError(409, {
        code: "older_auto_start_failed",
        message: "The older automatic start failed.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "older start settled late", rawAction: null },
      }));
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "引导：等待自动发送" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["queued", "inFlightRejected", "inFlightResolved"] as const)(
    "retains %s follow-ups across recovery without automatic replay",
    async (scenario) => {
      let rejectStart!: (error: unknown) => void;
      let resolveStart!: () => void;
      const onStartFollowUp = vi.fn(() => new Promise<void>((resolve, reject) => {
        resolveStart = resolve;
        rejectStart = reject;
      }));
      const workspaceActions = actions({ onStartFollowUp });
      const running = thread("recover-follow-ups", "正在工作", true);
      const completed = thread("recover-follow-ups", "工作完成", false);
      const workspace = (selected: ThreadResource, recoveryRevision = 0, disabled = false) => (
        <ConversationWorkspace
          actions={workspaceActions}
          active
          capabilities={[]}
          disabled={disabled}
          interactions={[]}
          models={[model]}
          permissionMode="ask"
          recoveryRevision={recoveryRevision}
          selectedModelId={model.modelId}
          thread={selected}
          threads={{ [selected.id]: selected }}
        />
      );
      const view = render(workspace(running));
      const input = screen.getByRole("textbox", { name: "发送消息" });
      for (const prompt of ["恢复前第一条", "恢复前第二条"]) {
        fireEvent.change(input, { target: { value: prompt } });
        fireEvent.submit(input.closest("form")!);
        await screen.findByText(prompt);
      }
      if (scenario !== "queued") {
        view.rerender(workspace(completed));
        await waitFor(() => expect(onStartFollowUp).toHaveBeenCalledOnce());
      }
      view.rerender(workspace(completed, 1, true));
      expect(screen.getByText("恢复前第一条")).toBeVisible();
      expect(screen.getByText("恢复前第二条")).toBeVisible();
      view.rerender(workspace(completed, 1));
      if (scenario !== "queued") {
        await act(async () => {
          if (scenario === "inFlightRejected") rejectStart(new Error("old backend stopped"));
          else resolveStart();
        });
      }
      expect(onStartFollowUp).toHaveBeenCalledTimes(scenario === "queued" ? 0 : 1);
      expect(screen.getAllByText("恢复前第一条")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "删除：恢复前第一条" }));
      expect(screen.getByText("恢复前第二条")).toBeVisible();
      expect(onStartFollowUp).toHaveBeenCalledTimes(scenario === "queued" ? 0 : 1);
    },
  );

  it("returns guidance discarded by a resync to the queue for explicit sending", async () => {
    let settleGuide!: () => void;
    const onGuideFollowUp = vi.fn(() => new Promise<void>((resolve) => {
      settleGuide = resolve;
    }));
    const onStartFollowUp = vi.fn(async () => undefined);
    const workspaceActions = actions({ onGuideFollowUp, onStartFollowUp });
    const running = thread("resync-guidance", "正在工作", true);
    const workspace = (discardedGuidanceRevision = 0) => (
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        discardedGuidanceRevision={discardedGuidanceRevision}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={running}
        threads={{ [running.id]: running }}
      />
    );
    const view = render(workspace());
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "引导中被 resync 打断" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "引导：引导中被 resync 打断" }));
    await waitFor(() => expect(onGuideFollowUp).toHaveBeenCalledOnce());

    // The event gap discards the steer the Backend may or may not have run.
    view.rerender(workspace(1));
    await act(async () => {
      settleGuide();
      await Promise.resolve();
    });

    const queue = screen.getByRole("list", { name: "后续消息" });
    expect(queue).toHaveTextContent("引导中被 resync 打断");
    expect(queue).toHaveTextContent("未自动发送，需你点“引导”后才会执行");
    // The optimistic echo must not also claim the message was delivered.
    expect(screen.getAllByText("引导中被 resync 打断")).toHaveLength(1);
    expect(onGuideFollowUp).toHaveBeenCalledOnce();
    expect(onStartFollowUp).not.toHaveBeenCalled();
  });

  it("lets the customer resend or discard guidance whose delivery was never confirmed", async () => {
    const onResendDiscardedGuidance = vi.fn(async () => undefined);
    const onDismissDiscardedGuidance = vi.fn();
    const selected = thread("unconfirmed", "正在工作", true);
    const guidance = [
      {
        id: "discarded-1",
        threadId: selected.id,
        prompt: "补一段风险说明",
        request: { prompt: "补一段风险说明", explicitSkills: [], externalCapabilities: [] },
      },
      {
        id: "discarded-other",
        threadId: "another-thread",
        prompt: "别的任务的消息",
        request: { prompt: "别的任务的消息", explicitSkills: [], externalCapabilities: [] },
      },
    ];
    render(
      <ConversationWorkspace
        actions={actions({ onResendDiscardedGuidance, onDismissDiscardedGuidance })}
        active
        capabilities={[]}
        disabled={false}
        discardedGuidance={guidance}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={selected}
        threads={{ [selected.id]: selected }}
      />,
    );

    const list = screen.getByRole("list", { name: "未确认送达的消息" });
    expect(list).toHaveTextContent("补一段风险说明");
    expect(list).toHaveTextContent("无法确认是否已执行，请你决定是否重新发送");
    // Another task's pending decision must not surface inside this conversation.
    expect(list).not.toHaveTextContent("别的任务的消息");

    fireEvent.click(screen.getByRole("button", { name: "重新发送：补一段风险说明" }));
    await waitFor(() => expect(onResendDiscardedGuidance).toHaveBeenCalledWith("discarded-1"));
    fireEvent.click(screen.getByRole("button", { name: "丢弃：补一段风险说明" }));
    expect(onDismissDiscardedGuidance).toHaveBeenCalledWith("discarded-1");
  });

  it("retains one rejected automatic follow-up without retrying it on render", async () => {
    const onStartFollowUp = vi.fn(async () => {
      throw new LocalApiError(503, {
        code: "follow_up_backend_offline",
        message: "The queued follow-up could not start.",
        action: "Restore the backend connection, then guide the retained message.",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "FOLLOW_UP_STORE_OFFLINE",
          rawMessage: "follow-up scheduler rejected the retained request",
          rawAction: null,
        },
      });
    });
    const workspaceActions = actions({ onStartFollowUp });
    const running = thread("failed-auto", "正在工作", true);
    const completed = thread("failed-auto", "工作完成", false);
    const view = renderWorkspace(running, workspaceActions, { [running.id]: running });
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "保留这条后续" } });
    fireEvent.submit(input.closest("form")!);

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={completed}
        threads={{ [completed.id]: completed }}
      />,
    );

    await waitFor(() => expect(onStartFollowUp).toHaveBeenCalledOnce());
    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "follow_up_backend_offline",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("follow-up scheduler rejected the retained request");
    expect(screen.getByText("保留这条后续")).toBeVisible();
    // The queue behind a held head does not move on its own, so say so instead of looking pending.
    expect(screen.getByRole("list", { name: "后续消息" }))
      .toHaveTextContent("未自动发送，需你点“引导”后才会执行");

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={completed}
        threads={{ [completed.id]: completed }}
      />,
    );
    await act(async () => { await Promise.resolve(); });

    expect(onStartFollowUp).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "follow_up_backend_offline",
    );
  });

  it("keeps queued follow-ups when visiting another task remounts the workspace", async () => {
    const followUpQueue = new FollowUpQueueStore();
    const running = thread("running", "正在工作", true);
    const other = thread("other", "另一个任务");
    const workspaceActions = actions({
      onStartFollowUp: vi.fn(async () => undefined),
    });
    const threads = { [running.id]: running, [other.id]: other };
    const workspace = (revision: number, selected: ThreadResource) => (
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        followUpQueue={followUpQueue}
        interactions={[]}
        key={revision}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={selected}
        threads={threads}
      />
    );
    const view = render(workspace(0, running));
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "等它做完再改结论" } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByText("等它做完再改结论")).toBeVisible();

    // Selecting another task bumps `workspaceRevision`, which remounts this workspace.
    view.rerender(workspace(1, other));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText("等它做完再改结论")).not.toBeInTheDocument();

    view.rerender(workspace(2, running));

    expect(await screen.findByText("等它做完再改结论")).toBeVisible();
    expect(workspaceActions.onStartFollowUp).not.toHaveBeenCalled();
  });

  it("starts a retained follow-up from the queue action once its turn has ended", async () => {
    const onStartFollowUp = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "follow_up_backend_offline",
        message: "The queued follow-up could not start.",
        action: "Restore the backend connection, then guide the retained message.",
        retryable: true,
      }))
      .mockResolvedValue(undefined);
    const workspaceActions = actions({ onStartFollowUp });
    const running = thread("retained", "正在工作", true);
    const completed = thread("retained", "工作完成", false);
    const view = renderWorkspace(running, workspaceActions, { [running.id]: running });
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "补一段风险说明" } });
    fireEvent.submit(input.closest("form")!);

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={completed}
        threads={{ [completed.id]: completed }}
      />,
    );
    await waitFor(() => expect(onStartFollowUp).toHaveBeenCalledOnce());
    expect(await screen.findByText("补一段风险说明")).toBeVisible();

    const retry = screen.getByRole("button", { name: "引导：补一段风险说明" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);

    await waitFor(() => expect(onStartFollowUp).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("补一段风险说明")).not.toBeInTheDocument());
  });

  it("keeps a new Thread's max effort when the Composer remounts", async () => {
    const onSend = vi.fn(async () => undefined);
    const selected = {
      ...thread("thread-max", "上一轮"),
      reasoningEffort: "max" as const,
    };
    const workspaceActions = actions({ onSend });
    const view = render(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        composerKey="new-task"
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        threads={{}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "思考深度：高" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最高" }));
    expect(screen.getByRole("button", { name: "思考深度：最高" })).toBeVisible();

    view.rerender(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        composerKey={`thread:${selected.id}`}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={selected}
        threads={{ [selected.id]: selected }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "思考深度：最高" })).toBeVisible();
    });
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "下一轮" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith(
      "下一轮",
      [],
      [],
      "max",
      "ask",
    ));
  });

  it("persists a manual effort on an existing Thread without sending a turn", async () => {
    const onReasoningEffortChange = vi.fn(async () => undefined);
    const onSend = vi.fn(async () => undefined);
    const selected = {
      ...thread("thread-existing", "上一轮"),
      reasoningEffort: "high" as const,
    };
    render(
      <ConversationWorkspace
        actions={actions({ onReasoningEffortChange, onSend })}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        selectedModelId={model.modelId}
        thread={selected}
        threads={{ [selected.id]: selected }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "思考深度：高" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最高" }));

    await waitFor(() => expect(onReasoningEffortChange).toHaveBeenCalledWith("max"));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "思考深度：最高" })).toBeVisible();
  });

  it("restores the authoritative effort when immediate persistence fails", async () => {
    const onReasoningEffortChange = vi.fn(async () => {
      throw new LocalApiError(503, {
        code: "reasoning_effort_update_failed",
        message: "failed",
      });
    });
    const selected = {
      ...thread("thread-existing", "上一轮"),
      reasoningEffort: "high" as const,
    };
    renderWorkspace(
      selected,
      actions({ onReasoningEffortChange }),
      { [selected.id]: selected },
    );

    fireEvent.click(screen.getByRole("button", { name: "思考深度：高" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最高" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "思考深度：高" })).toBeVisible();
    });
    expect(onReasoningEffortChange).toHaveBeenCalledWith("max");
  });

  it("passes one semantic station resolver into the shared Composer", async () => {
    const onResult = vi.fn();
    const resolve = vi.fn(async () => ({
      kind: "quote" as const,
      title: "公众号文章",
      text: "跨层传入的引用",
    }));
    render(
      <ConversationWorkspace
        actions={actions()}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        onResolveTransferStationItem={resolve}
        onTransferStationItemResult={onResult}
        permissionMode="ask"
        selectedModelId={model.modelId}
        threads={{}}
      />,
    );

    const form = screen.getByRole("textbox", { name: "发送消息" }).closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("workspace-item") });

    expect(await screen.findByText("跨层传入的引用")).toBeInTheDocument();
    expect(resolve).toHaveBeenCalledWith("workspace-item");
    expect(onResult).toHaveBeenCalledWith("workspace-item", null);
  });

  it("opens an agent-cited local file through the workspace preview action", () => {
    const selected = thread("selected", "ignored");
    selected.turns[0]!.items = [{
      id: "agent-file-link",
      kind: "agentMessage",
      state: "completed",
      terminalInteractionCount: 0,
      text: "查看 [行业报告.docx](D:/work/行业报告.docx)",
    }];
    const onOpenFilePath = vi.fn();

    renderWorkspace(selected, {
      ...actions(),
      onOpenFilePath,
    });
    fireEvent.click(screen.getByRole("link", { name: "行业报告.docx" }));

    expect(onOpenFilePath).toHaveBeenCalledWith("D:/work/行业报告.docx");
  });

  it("renders the explicit thread instead of any unrelated global active thread", () => {
    const selected = thread("selected", "显式首页对话");
    const ordinary = thread("ordinary", "普通任务对话");
    renderWorkspace(selected, actions(), {
      [selected.id]: selected,
      [ordinary.id]: ordinary,
    });

    expect(screen.getByText("显式首页对话")).toBeVisible();
    expect(screen.queryByText("普通任务对话")).not.toBeInTheDocument();
  });

  it("injects a welcome question without sending it", () => {
    const workspaceActions = actions();
    render(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        renderWelcome={(injectDraft) => (
          <button
            onClick={() => injectDraft({ attachments: [], prompt: "欢迎页问题" })}
            type="button"
          >
            欢迎页问题
          </button>
        )}
        selectedModelId={model.modelId}
        threads={{}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "欢迎页问题" }));
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("欢迎页问题");
    expect(workspaceActions.onSend).not.toHaveBeenCalled();
  });

  it("keeps an existing attachment when welcome content is injected", () => {
    const initialDraft: ConversationDraftSnapshot = {
      attachments: [{ kind: "file", name: "brief.pdf", path: "/tmp/brief.pdf" }],
      prompt: "",
      quotes: [],
      reasoningEffort: "high",
      skills: [],
    };
    render(
      <ConversationWorkspace
        actions={actions()}
        active
        capabilities={[]}
        disabled={false}
        initialDraft={initialDraft}
        interactions={[]}
        models={[model]}
        permissionMode="ask"
        renderWelcome={(injectDraft) => (
          <button
            onClick={() => injectDraft({ attachments: [], prompt: "补充要求" })}
            type="button"
          >
            补充要求
          </button>
        )}
        selectedModelId={model.modelId}
        threads={{}}
      />,
    );
    expect(screen.getByText("brief.pdf")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "补充要求" }));

    expect(screen.getByText("brief.pdf")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("补充要求");
  });

  it("switches complete Composer drafts by workspace key", async () => {
    const onDraftChange = vi.fn();
    const workspaceActions = actions();
    const draftA: ConversationDraftSnapshot = {
      attachments: [{ kind: "file", name: "a.pdf", path: "/tmp/a.pdf" }],
      prompt: "草稿 A",
      quotes: ["引用 A"],
      reasoningEffort: "max",
      skills: [],
    };
    const draftB: ConversationDraftSnapshot = {
      attachments: [],
      prompt: "草稿 B",
      quotes: [],
      reasoningEffort: "high",
      skills: [],
    };
    const commonProps = {
      actions: workspaceActions,
      active: true,
      capabilities: [],
      disabled: false,
      interactions: [],
      models: [model],
      onDraftChange,
      permissionMode: "ask" as const,
      selectedModelId: model.modelId,
      threads: {},
    };
    const rendered = render(
      <ConversationWorkspace
        {...commonProps}
        composerKey="draft-a"
        initialDraft={draftA}
      />,
    );

    const input = screen.getByRole("textbox", { name: "发送消息" });
    expect(input).toHaveValue("草稿 A");
    expect(screen.getByText("a.pdf")).toBeVisible();
    expect(screen.getByLabelText("已引用内容")).toHaveTextContent("引用 A");
    fireEvent.change(input, { target: { value: "编辑后的草稿 A" } });
    await waitFor(() => expect(onDraftChange).toHaveBeenLastCalledWith({
      ...draftA,
      prompt: "编辑后的草稿 A",
    }));

    rendered.rerender(
      <ConversationWorkspace
        {...commonProps}
        composerKey="draft-b"
        initialDraft={draftB}
      />,
    );
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("草稿 B");
    expect(screen.queryByText("a.pdf")).not.toBeInTheDocument();
  });

  it("passes the fixed PPT Pro presentation policy to the shared Composer", async () => {
    const workspaceActions = actions();
    render(
      <ConversationWorkspace
        actions={workspaceActions}
        active
        capabilities={[{
          id: "catalyst-ppt-pro",
          version: "7.4.2",
          kind: "skill",
        }]}
        disabled={false}
        fixedSkillLabel="PPT Pro"
        initialSkills={[{ id: "catalyst-ppt-pro", version: "7.4.2" }]}
        interactions={[]}
        lockedSkillIds={["catalyst-ppt-pro"]}
        models={[pptProModel]}
        permissionMode="ask"
        selectedModelId={pptProModel.modelId}
        showModel={false}
        showSkillPicker={false}
        threads={{}}
      />,
    );

    expect(screen.getByLabelText("固定技能：PPT Pro")).toBeVisible();
    expect(screen.queryByRole("button", { name: /技能/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /当前模型/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /思考深度/ })).toBeVisible();

    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "继续完善" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(workspaceActions.onSend).toHaveBeenCalledWith(
      "继续完善",
      [{ id: "catalyst-ppt-pro", version: "7.4.2" }],
      [],
      "high",
      "ask",
    ));
  });

  it("queues a send while the explicit thread is running", async () => {
    const running = thread("running", "正在回答", true);
    const workspaceActions = actions();
    renderWorkspace(running, workspaceActions, { [running.id]: running });
    const textbox = screen.getByRole("textbox", { name: "发送消息" });

    fireEvent.change(textbox, { target: { value: "排队问题" } });
    fireEvent.click(screen.getByRole("button", { name: "排队发送" }));

    expect(await screen.findByText("排队问题")).toBeVisible();
    expect(workspaceActions.onSend).not.toHaveBeenCalled();
  });

  it("keeps the submitted prompt editable when the adapter rejects it", async () => {
    const workspaceActions = actions({
      onSend: vi.fn(async () => {
        throw new Error("send_failed");
      }),
    });
    renderWorkspace(undefined, workspaceActions);
    const textbox = screen.getByRole("textbox", { name: "发送消息" });

    fireEvent.change(textbox, { target: { value: "不要丢失" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(workspaceActions.onSend).toHaveBeenCalledOnce());
    expect(textbox).toHaveValue("不要丢失");
  });

  it("keeps a launcher submission until a user item outside its baseline arrives", async () => {
    const previous = thread("previous", "旧任务");
    const next = thread("next", "启动页新任务");
    const onExternalOptimisticClear = vi.fn();
    const workspaceActions = actions();
    const commonProps = {
      actions: workspaceActions,
      active: true,
      capabilities: [],
      disabled: false,
      externalOptimisticSubmission: {
        attachments: [],
        knownUserItemIds: [`${previous.id}-item`],
        prompt: "启动页新任务",
        revision: 1,
      },
      interactions: [],
      models: [model],
      onExternalOptimisticClear,
      permissionMode: "ask" as const,
      selectedModelId: model.modelId,
    };
    const rendered = render(
      <ConversationWorkspace
        {...commonProps}
        thread={previous}
        threads={{ [previous.id]: previous }}
      />,
    );

    expect(screen.getByTestId("optimistic-user-message")).toHaveTextContent(
      "启动页新任务",
    );
    expect(onExternalOptimisticClear).not.toHaveBeenCalled();

    rendered.rerender(
      <ConversationWorkspace
        {...commonProps}
        thread={next}
        threads={{ [next.id]: next }}
      />,
    );

    await waitFor(() => expect(onExternalOptimisticClear).toHaveBeenCalledOnce());
  });

  // The 90s stall-guard test went away with the watchdog itself: main removed it once a turn's
  // terminal state started arriving as real turn/completed + `error` notifications folded into
  // turn.state, matching the official Codex desktop.
});

function stationTransfer(itemId: string): DataTransfer {
  const values = new Map<string, string>();
  const dataTransfer = {
    effectAllowed: "uninitialized",
    files: [],
    get types() { return [...values.keys()]; },
    getData: (type: string) => values.get(type) ?? "",
    setData: (type: string, value: string) => { values.set(type, value); },
  } as unknown as DataTransfer;
  writeTransferStationItem(dataTransfer, itemId);
  return dataTransfer;
}
