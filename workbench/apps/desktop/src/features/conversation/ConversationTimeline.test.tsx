// Boundary: Renderer tests for authoritative timeline projection.

import { resolve } from "node:path";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ArtifactResource,
  PendingInteraction,
  ThreadResource,
} from "../../local-backend/contracts";
import { readCssEntry } from "../../test/read-css-entry";
import { ConversationTimeline } from "./ConversationTimeline";
import { clearConversationThumbnailCache } from "./conversation-image-loader";

const conversationCss = readCssEntry(
  resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"),
);
const activityCss = readCssEntry(
  resolve(process.cwd(), "src/features/conversation/activity/activity.css"),
);

function artifactResource(
  id: string,
  name: string,
  mimeType: string,
): ArtifactResource {
  return {
    id,
    digest: id.padEnd(64, "a"),
    name,
    size: 42,
    mimeType,
    materializedPath: `/app-data/artifacts/thread-1/turn-1/${id}/${name}`,
    sourceRelativePath: `reports/${name}`,
    captureKind: "autoCreated",
    completionStatus: "complete",
    createdAt: 10,
    finalizedAt: 11,
    provenance: {
      threadId: "thread-1",
      turnId: "turn-1",
      quickstartId: null,
      configVersion: null,
      skillReleases: [],
    },
  };
}

describe("ConversationTimeline", () => {
  it("puts delivery files before the final reply and expands completed execution without hiding user answers", () => {
    render(<ConversationTimeline interactions={[]} onRespond={vi.fn()} surface="main" onOpenFilePath={vi.fn()} thread={{ id: "compact-thread", name: null, preview: "", ephemeral: false, modelProvider: "catalyst", cwd: "/task", turns: [{ id: "compact-turn", state: "completed", items: [
      { id: "user", kind: "userMessage", state: "completed", text: "请统计客服工单" },
      { id: "progress", kind: "agentMessage", state: "completed", text: "正在核对原始数据" },
      { id: "tool", kind: "commandExecution", state: "completed", command: "read.csv" },
      { id: "answer", kind: "userMessage", state: "completed", text: "按渠道汇总" },
      { id: "final", kind: "agentMessage", state: "completed", text: "最终统计已完成 [工单.xlsx](/task/工单.xlsx)" },
    ] }] }} />);
    expect(screen.getByText("请统计客服工单")).toBeVisible();
    expect(screen.getByText("按渠道汇总")).toBeVisible();
    expect(screen.queryByText("正在核对原始数据")).not.toBeInTheDocument();
    const delivery = screen.getByRole("region", { name: "交付文件 1 个" });
    const reply = screen.getByText(/最终统计已完成/);
    expect(delivery.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /查看执行过程/ }));
    expect(screen.getByText("正在核对原始数据")).toBeVisible();
    expect(screen.getAllByRole("region", { name: "交付文件 1 个" })).toHaveLength(1);
    const collapseButtons = screen.getAllByRole("button", { name: /收起执行过程/ });
    expect(collapseButtons).toHaveLength(2);
    expect(collapseButtons[0]).toHaveFocus();
    expect(collapseButtons[0].compareDocumentPosition(screen.getByText("正在核对原始数据")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(collapseButtons[1].compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(collapseButtons[0]);
    expect(screen.queryByText("正在核对原始数据")).not.toBeInTheDocument();
    expect(screen.getByText("按渠道汇总")).toBeVisible();
    expect(screen.getByRole("button", { name: /查看执行过程/ })).toHaveFocus();
  });

  it("waits only for a live user input matching the current thread and turn, then resumes", () => {
    const thread: ThreadResource = {
      id: "thread-qa",
      name: null,
      preview: "",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "",
      turns: [
        {
          id: "turn-qa",
          state: "inProgress",
          items: [
            { id: "read", kind: "commandExecution", state: "completed" },
            {
              id: "agent",
              kind: "agentMessage",
              state: "completed",
              text: "请确认受众。",
            },
          ],
        },
      ],
    };
    const pending: PendingInteraction = {
      id: "input-qa",
      kind: "userInput",
      threadId: thread.id,
      turnId: "turn-qa",
      expiresAtMs: Date.now() + 60_000,
      questions: [
        {
          id: "audience",
          header: "受众",
          question: "写给谁？",
          isOther: true,
          isSecret: false,
          options: [{ label: "同事", description: "团队成员" }],
        },
      ],
    };
    const props = {
      onRespond: vi.fn(async () => undefined),
      surface: "main" as const,
      thread,
    };
    const view = render(<ConversationTimeline {...props} interactions={[]} />);
    for (const mismatch of [
      { threadId: "other-thread" },
      { turnId: "other-turn" },
      { turnId: undefined },
      { kind: "commandApproval" as const },
      { expiresAtMs: Date.now() - 1 },
    ]) {
      view.rerender(
        <ConversationTimeline
          {...props}
          interactions={[{ ...pending, ...mismatch }]}
        />,
      );
      expect(view.container.querySelector(".cx-row--live")).toHaveTextContent(
        "正在输出",
      );
      expect(view.container.querySelector(".cx-row--live time")).not.toBeNull();
    }
    view.rerender(<ConversationTimeline {...props} interactions={[pending]} />);
    expect(view.container.querySelector(".cx-row--live")).toHaveTextContent(
      "等待你回答",
    );
    expect(view.container.querySelector(".cx-row--live time")).toBeNull();
    expect(view.container.querySelector(".conversation-timeline")).toHaveClass(
      "has-user-input",
    );
    view.rerender(<ConversationTimeline {...props} interactions={[]} />);
    expect(view.container.querySelector(".cx-row--live")).toHaveTextContent(
      "正在输出",
    );
    expect(
      view.container.querySelector(".conversation-timeline"),
    ).not.toHaveClass("has-user-input");
  });
  it("shows load, pending, and retry states only on the main timeline", () => {
    const onLoadOlderHistory = vi.fn(async () => undefined);
    const thread: ThreadResource = {
      id: "thread-1",
      name: null,
      preview: "history",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "",
      turns: [],
    };
    const historyStatus = {
      nextCursor: "older",
      activeTurnId: null,
      loadingOlder: false,
      failure: null,
    };
    const view = render(
      <ConversationTimeline
        historyStatus={historyStatus}
        interactions={[]}
        onLoadOlderHistory={onLoadOlderHistory}
        onRespond={vi.fn()}
        surface="main"
        thread={thread}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "加载更早记录" }));
    expect(onLoadOlderHistory).toHaveBeenCalledOnce();

    view.rerender(
      <ConversationTimeline
        historyStatus={{ ...historyStatus, loadingOlder: true }}
        interactions={[]}
        onLoadOlderHistory={onLoadOlderHistory}
        onRespond={vi.fn()}
        surface="main"
        thread={thread}
      />,
    );
    expect(screen.getByRole("button", { name: "正在加载" })).toBeDisabled();

    view.rerender(
      <ConversationTimeline
        historyStatus={{
          ...historyStatus,
          failure: {
            code: "thread_history_load_failed",
            message: "unavailable",
            action: "retry",
            status: 503,
            retryable: true,
            diagnostic: null,
          },
        }}
        interactions={[]}
        onLoadOlderHistory={onLoadOlderHistory}
        onRespond={vi.fn()}
        surface="main"
        thread={thread}
      />,
    );
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(screen.getByText("更早记录加载失败")).toBeVisible();

    view.rerender(
      <ConversationTimeline
        historyStatus={historyStatus}
        interactions={[]}
        onLoadOlderHistory={onLoadOlderHistory}
        onRespond={vi.fn()}
        surface="side"
        thread={thread}
      />,
    );
    expect(screen.queryByRole("button", { name: "加载更早记录" })).toBeNull();
  });

  it("delegates bounded virtual row geometry to the virtualizer", async () => {
    const viewport = document.createElement("div");
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 560,
    });
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      value: 60_000,
    });
    viewport.scrollTop = 0;
    const heightMock = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.dataset.rowKey;
        return this === viewport
          ? 560
          : rowKey?.startsWith("user:")
            ? 120
            : rowKey?.startsWith("footer:")
              ? 96
              : rowKey?.startsWith("segment:")
                ? 240
                : 0;
      });
    const widthMock = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockReturnValue(800);
    document.body.append(viewport);
    const historicalItems = [
      {
        id: "user-historical",
        kind: "userMessage" as const,
        state: "completed" as const,
        text: "historical question",
      },
      ...Array.from({ length: 194 }, (_, index) => [
        {
          id: `reasoning-${index}`,
          kind: "reasoning" as const,
          state: "completed" as const,
        },
        {
          id: `command-${index}`,
          kind: "commandExecution" as const,
          state: "completed" as const,
          command: `command ${index}`,
        },
        {
          id: `agent-${index}`,
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: `historical response ${index}`,
        },
      ]).flat(),
    ];
    const thread: ThreadResource = {
      id: "thread-long",
      name: null,
      preview: "long conversation",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [
        {
          id: "turn-historical",
          state: "completed",
          items: historicalItems,
        },
        {
          id: "turn-latest",
          state: "completed",
          items: [
            {
              id: "user-latest",
              kind: "userMessage" as const,
              state: "completed" as const,
              text: "latest question",
            },
            {
              id: "agent-latest",
              kind: "agentMessage" as const,
              state: "completed" as const,
              text: "latest response",
            },
          ],
        },
      ],
    };

    const { container } = render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={thread}
        viewportRef={{ current: viewport }}
      />,
      { container: viewport },
    );

    await waitFor(() =>
      expect(
        container.querySelectorAll(".conversation-timeline-row").length,
      ).toBeGreaterThan(0),
    );
    expect(
      container.querySelectorAll(".conversation-timeline-row").length,
    ).toBeLessThanOrEqual(12);
    expect(
      container.querySelectorAll(".message-agentMessage").length,
    ).toBeLessThanOrEqual(12);
    expect(
      container.querySelector<HTMLElement>(".conversation-virtual-content")
        ?.style.height,
    ).not.toBe("");
    expect(
      Array.from(
        container.querySelectorAll<HTMLElement>(".conversation-timeline-row"),
      ).every((row) => !row.style.transform),
    ).toBe(true);
    expect(
      Array.from(
        container.querySelectorAll<HTMLElement>(".conversation-timeline-row"),
      ).every((row) => Boolean(row.style.top)),
    ).toBe(true);
    expect(conversationCss).toMatch(
      /\.conversation-timeline-row\.is-virtual\s*\{[^}]*position:\s*absolute/s,
    );
    expect(screen.queryByText("historical response 0")).toBeNull();
    heightMock.mockRestore();
    widthMock.mockRestore();
    viewport.remove();
  });

  it("preserves measured row positions after a hidden timeline becomes visible", async () => {
    const observers = new Set<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }>();
    class ControlledResizeObserver {
      targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) {
        observers.add(this);
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        observers.delete(this);
      }
    }
    vi.stubGlobal("ResizeObserver", ControlledResizeObserver);
    const viewport = document.createElement("div");
    let viewportHeight = 560;
    const height = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this === viewport) return viewportHeight;
        if (this.dataset.rowKey?.startsWith("user:")) return 280;
        if (this.dataset.rowKey?.startsWith("segment:")) return 200;
        return 20;
      });
    const width = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockReturnValue(800);
    Object.defineProperty(viewport, "clientHeight", {
      get: () => viewportHeight,
    });
    Object.defineProperty(viewport, "clientWidth", { value: 800 });
    document.body.append(viewport);
    const thread: ThreadResource = {
      id: "long-prompt-thread",
      name: null,
      preview: "long prompt",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "",
      turns: [
        {
          id: "long-prompt-turn",
          state: "inProgress",
          items: [
            {
              id: "long-user",
              kind: "userMessage",
              state: "completed",
              text: "PPT需求。".repeat(80),
            },
            {
              id: "streaming-agent",
              kind: "agentMessage",
              state: "streaming",
              text: "正在制作三页演示文稿。",
            },
          ],
        },
      ],
    };
    const resizeViewport = async (nextHeight: number) => {
      await act(async () => {
        viewportHeight = nextHeight;
        for (const observer of observers) {
          const entries = Array.from(observer.targets)
            .filter(
              (target) =>
                target === viewport || (target as HTMLElement).dataset.rowKey,
            )
            .map(
              (target) =>
                ({
                  target,
                  borderBoxSize: [
                    {
                      inlineSize: nextHeight === 0 ? 0 : 800,
                      blockSize:
                        nextHeight === 0
                          ? 0
                          : (target as HTMLElement).offsetHeight,
                    },
                  ],
                }) as unknown as ResizeObserverEntry,
            );
          if (entries.length) {
            observer.callback(entries, observer as unknown as ResizeObserver);
          }
        }
        await new Promise<void>((resolveFrame) =>
          requestAnimationFrame(() => resolveFrame()),
        );
      });
    };
    try {
      const view = render(
        <ConversationTimeline
          interactions={[]}
          onRespond={vi.fn()}
          surface="main"
          thread={thread}
          viewportRef={{ current: viewport }}
        />,
        { container: viewport },
      );
      const positions = () =>
        Array.from(
          viewport.querySelectorAll<HTMLElement>(".conversation-timeline-row"),
          (row) => row.style.top,
        );
      await waitFor(() =>
        expect(positions()).toEqual(["20px", "300px", "500px"]),
      );
      await resizeViewport(0);
      // display:none reports zero for both the viewport and all observed rows.
      // These are unavailable measurements, not newly collapsed messages.
      await waitFor(() =>
        expect(positions()).toEqual(["20px", "300px", "500px"]),
      );
      await resizeViewport(560);
      await waitFor(() =>
        expect(positions()).toEqual(["20px", "300px", "500px"]),
      );
      view.unmount();
    } finally {
      cleanup();
      height.mockRestore();
      width.mockRestore();
      vi.unstubAllGlobals();
      viewport.remove();
    }
  });

  it("leaves the side conversation unvirtualized", () => {
    const viewport = document.createElement("div");
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 280,
    });
    viewport.scrollTop = 2_520;
    const thread: ThreadResource = {
      id: "thread-side-long",
      name: null,
      preview: "side conversation",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: Array.from({ length: 10 }, (_, index) => ({
        id: `turn-${index}`,
        state: "completed" as const,
        items: [
          {
            id: `user-${index}`,
            kind: "userMessage" as const,
            state: "completed" as const,
            text: `side message ${index}`,
          },
        ],
      })),
    };

    const { container } = render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="side"
        thread={thread}
        viewportRef={{ current: viewport }}
      />,
    );

    expect(screen.getByText("side message 0")).toBeVisible();
    expect(screen.getByText("side message 9")).toBeVisible();
    expect(container.querySelector(".conversation-timeline-row")).toBeNull();
  });

  it("keeps retry diagnostics out of the customer-visible notice", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-1",
          name: null,
          preview: "error",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              items: [
                {
                  id: "error-1",
                  kind: "error",
                  state: "completed",
                  errorMessage: "Reconnecting... 1/5",
                  willRetry: true,
                  errorKind: "responseStreamDisconnected",
                  errorStatusCode: 502,
                },
              ],
            },
          ],
        }}
      />,
    );

    const notice = document.querySelector(".turn-retry-notice");
    expect(notice).not.toBeNull();
    expect(notice?.querySelector(".turn-retry-code")).toBeNull();
    expect(notice).not.toHaveTextContent("responseStreamDisconnected");
    expect(notice).not.toHaveTextContent("HTTP 502");
    // A reconnect that is still in flight must not borrow the dead-turn styling.
    expect(document.querySelector(".turn-error-notice")).toBeNull();
    expect(notice).toHaveTextContent("正在重新连接");
    // The count is split out so it can carry warning amber while the words stay muted; the raw
    // English `Reconnecting... 1/5` must never reach the user.
    expect(notice?.querySelector(".turn-retry-count")).toHaveTextContent("1/5");
    expect(notice).not.toHaveTextContent("Reconnecting");
  });

  it("renders a reconnect notice without a counter when the message is not the core format", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-1",
          name: null,
          preview: "error",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              items: [
                {
                  id: "error-1",
                  kind: "error",
                  state: "completed",
                  errorMessage: "upstream hung up",
                  willRetry: true,
                },
              ],
            },
          ],
        }}
      />,
    );

    const notice = document.querySelector(".turn-retry-notice");
    expect(notice).toHaveTextContent("正在重新连接");
    expect(notice?.querySelector(".turn-retry-count")).toBeNull();
    // Falling back to the raw upstream string would leak English into the timeline.
    expect(notice).not.toHaveTextContent("upstream hung up");
  });

  it.each(["inProgress", "failed", "interrupted", "completed"] as const)(
    "hides a recovered reconnect only after a subsequent reply completes the %s turn",
    (state) => {
      const { container } = render(
        <ConversationTimeline
          interactions={[]}
          onRespond={vi.fn()}
          surface="main"
          thread={{
            id: "thread-recovery",
            name: null,
            preview: "",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "",
            turns: [
              {
                id: "turn-recovery",
                state,
                items: [
                  {
                    id: "retry",
                    kind: "error",
                    state: "completed",
                    willRetry: true,
                    errorMessage: "Reconnecting... 1/5",
                  },
                  {
                    id: "final",
                    kind: "agentMessage",
                    state: "completed",
                    text: "资料已核对，分析已完成。",
                  },
                ],
              },
            ],
          }}
        />,
      );
      expect(screen.getByText("资料已核对，分析已完成。")).toBeVisible();
      const notice = container.querySelector(".turn-retry-notice");
      if (state === "completed") expect(notice).toBeNull();
      else expect(notice).toHaveTextContent("正在重新连接");
    },
  );

  it.each(["before-retry", "empty"] as const)(
    "keeps an unresolved reconnect when the completed turn's reply is %s",
    (reply) => {
      const retry = {
        id: "retry",
        kind: "error" as const,
        state: "completed" as const,
        willRetry: true,
        errorMessage: "Reconnecting... 1/5",
      };
      const agent = {
        id: "agent",
        kind: "agentMessage" as const,
        state: "completed" as const,
        text: reply === "empty" ? "  " : "继续检查。",
      };
      const { container } = render(
        <ConversationTimeline
          interactions={[]}
          onRespond={vi.fn()}
          surface="main"
          thread={{
            id: "thread-unresolved",
            name: null,
            preview: "",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "",
            turns: [
              {
                id: "turn-unresolved",
                state: "completed",
                items: reply === "empty" ? [retry, agent] : [agent, retry],
              },
            ],
          }}
        />,
      );
      expect(container.querySelector(".turn-retry-notice")).toHaveTextContent(
        "正在重新连接",
      );
    },
  );

  it.each([
    ["usageLimitExceeded", undefined, "当前账户的使用额度已用完"],
    ["unauthorized", 401, "模型服务授权已失效"],
    ["httpConnectionFailed", 403, "当前账户无权使用此模型服务"],
    ["responseStreamDisconnected", 502, "连接已中断"],
    ["responseStreamDisconnected", 429, "模型服务请求过于频繁"],
    ["badRequest", 400, "请调整发送内容后重试"],
  ] as const)(
    "uses safe recovery copy for terminal %s failures",
    async (errorKind, errorStatusCode, copy) => {
      const writeText = vi.fn(async (_text: string) => undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      render(
        <ConversationTimeline
          interactions={[]}
          onRespond={vi.fn()}
          surface="main"
          thread={{
            id: "thread-terminal",
            name: null,
            preview: "error",
            ephemeral: false,
            modelProvider: "catalyst",
            cwd: "D:/workspace",
            turns: [
              {
                id: "turn-terminal",
                state: "failed",
                items: [
                  {
                    id: "error-terminal",
                    kind: "error",
                    state: "completed",
                    errorMessage: "private upstream failure",
                    errorKind,
                    errorStatusCode,
                  },
                ],
              },
            ],
          }}
        />,
      );

      expect(screen.getByRole("alert")).toHaveTextContent(copy);
      expect(screen.getByRole("alert")).not.toHaveTextContent(
        "private upstream failure",
      );
      fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
      const copied = writeText.mock.calls[0][0];
      expect(copied).toContain(copy);
      expect(copied).toContain("错误代码：runtime_");
      if (errorStatusCode)
        expect(copied).toContain(`HTTP 状态：${errorStatusCode}`);
      expect(copied).not.toContain("private upstream failure");
    },
  );

  it("uses a safe fallback without exposing unknown runtime error fields", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-1",
          name: null,
          preview: "error",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "failed",
              items: [
                {
                  id: "error-1",
                  kind: "error",
                  state: "completed",
                  errorMessage: "token=private-message",
                  errorKind: "token=private-kind",
                  errorStatusCode: 9999,
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(document.querySelector(".turn-error-notice")).not.toBeNull();
    expect(document.querySelector(".turn-error-code")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0][0]).toContain("错误代码：turn_failed");
    expect(writeText.mock.calls[0][0]).not.toMatch(
      /private-message|private-kind|9999/u,
    );
  });

  it("keeps reading spacing scoped to the main chat", () => {
    expect(conversationCss).toMatch(
      /\.conversation-timeline\.is-main-chat \.message-agentMessage\s*\{[^}]*margin-bottom:\s*18px;/s,
    );
    expect(conversationCss).toMatch(
      /\.conversation-timeline\.is-main-chat \.main-chat-rich-text p\s*\{[^}]*margin:\s*0 0 12px;/s,
    );
  });

  it("uses muted typography for the active work-process owner", () => {
    expect(activityCss).toMatch(/\.cx-row\s*\{[^}]*font-size:\s*13\.5px/s);
    expect(activityCss).toMatch(
      /\.cx-row__title\s*\{[^}]*color:\s*var\(--cx-t2\)/s,
    );
    expect(activityCss).toMatch(
      /\.cx-row__meta\s*\{[^}]*color:\s*var\(--cx-t3\)[^}]*font-size:\s*11\.5px/s,
    );
  });

  afterEach(() => {
    cleanup();
    clearConversationThumbnailCache();
  });

  it("keeps the same main response node when a streaming turn completes", () => {
    const makeThread = (state: "inProgress" | "completed"): ThreadResource => ({
      id: "thread-stable",
      name: null,
      preview: "stable",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [
        {
          id: "turn-stable",
          state,
          items: [
            {
              id: "answer-stable",
              kind: "agentMessage",
              state: state === "inProgress" ? "streaming" : "completed",
              text: state === "inProgress" ? "正在输出" : "正在输出最终内容",
            },
          ],
        },
      ],
    });
    const { rerender } = render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={makeThread("inProgress")}
      />,
    );
    const streaming = screen.getByTestId("main-agent-response");

    rerender(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={makeThread("completed")}
      />,
    );

    expect(screen.getByTestId("main-agent-response")).toBe(streaming);
    expect(streaming).toHaveTextContent("正在输出最终内容");
  });

  it("keeps the same agent response node when a later tool starts", () => {
    const makeThread = (withLaterTool: boolean): ThreadResource => ({
      id: "thread-owner",
      name: null,
      preview: "owner",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [
        {
          id: "turn-owner",
          state: "inProgress",
          items: [
            {
              id: "tool-1",
              kind: "commandExecution",
              state: "completed",
              command: "pwd",
            },
            {
              id: "agent-1",
              kind: "agentMessage",
              state: withLaterTool ? "completed" : "streaming",
              text: "稳定回复",
            },
            ...(withLaterTool
              ? [
                  {
                    id: "tool-2",
                    kind: "commandExecution" as const,
                    state: "streaming" as const,
                    command: "ls",
                  },
                ]
              : []),
          ],
        },
      ],
    });
    const { rerender } = render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={makeThread(false)}
      />,
    );
    const response = screen.getByTestId("main-agent-response");

    rerender(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={makeThread(true)}
      />,
    );

    expect(screen.getByTestId("main-agent-response")).toBe(response);
    expect(screen.getByRole("region", { name: "工作过程" })).toHaveTextContent(
      "正在运行",
    );
  });

  it("applies the main presentation scope only when explicitly requested", () => {
    const thread: ThreadResource = {
      id: "thread-scope",
      name: null,
      preview: "scope",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [],
    };
    const { container, rerender } = render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={thread}
      />,
    );
    expect(
      container.querySelector(".conversation-timeline.is-main-chat"),
    ).toBeInTheDocument();

    rerender(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="side"
        thread={thread}
      />,
    );
    expect(
      container.querySelector(".conversation-timeline.is-main-chat"),
    ).toBeNull();
  });

  it("embeds a completed generated image once in its following same-turn reply", async () => {
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
          height: 512,
          modifiedAtMs: 10,
          name: "generated.png",
          path,
          previewUrl: "data:image/png;base64,cG5n",
          width: 512,
        })),
        inspectTurnAttachment: vi.fn(async () => null),
      },
    });
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "image",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "image-1",
                  kind: "imageGeneration",
                  state: "completed",
                  text: "湖泊",
                  savedPath: "/generated/generated.png",
                },
                {
                  id: "view-1",
                  kind: "imageView",
                  state: "completed",
                  text: "/generated/generated.png",
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "完成。\n\n![湖泊](generated.png)",
                },
              ],
            },
          ],
        }}
      />,
    );

    const reply = document.querySelector(".message-agentMessage");
    expect(reply).not.toBeNull();
    expect(await screen.findByRole("img", { name: "湖泊" })).toBeVisible();
    expect(reply?.querySelectorAll(".generated-image-preview")).toHaveLength(1);
    expect(document.querySelectorAll(".generated-image-preview")).toHaveLength(
      1,
    );
    expect(document.body).not.toHaveTextContent("/generated/generated.png");
  });

  it("keeps streaming and unconsumed completed images standalone", async () => {
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
          height: 512,
          modifiedAtMs: 10,
          name: "orphan.png",
          path,
          previewUrl: "data:image/png;base64,b3JwaGFu",
          width: 512,
        })),
        inspectTurnAttachment: vi.fn(async () => null),
      },
    });
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "images",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              items: [
                {
                  id: "streaming",
                  kind: "imageGeneration",
                  state: "streaming",
                  text: "绘制中",
                },
              ],
            },
            {
              id: "turn-2",
              state: "completed",
              items: [
                {
                  id: "orphan",
                  kind: "imageGeneration",
                  state: "completed",
                  text: "独立图片",
                  savedPath: "/generated/orphan.png",
                },
              ],
            },
          ],
        }}
      />,
    );

    const processSections = screen.getAllByRole("region", { name: "工作过程" });
    expect(processSections[0]).toHaveTextContent("正在生成图片");
    fireEvent.click(within(processSections[1]).getByRole("button"));
    fireEvent.click(
      within(processSections[1]).getByRole("button", { name: /图片已生成/ }),
    );
    expect(await screen.findByRole("img", { name: "独立图片" })).toBeVisible();
  });

  it("never carries a generated image into a later turn reply", async () => {
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
          height: 512,
          modifiedAtMs: 10,
          name: "turn-one.png",
          path,
          previewUrl: "data:image/png;base64,dHVybjE=",
          width: 512,
        })),
        inspectTurnAttachment: vi.fn(async () => null),
      },
    });
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "turns",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "image-1",
                  kind: "imageGeneration",
                  state: "completed",
                  text: "第一轮图片",
                  savedPath: "/generated/turn-one.png",
                },
              ],
            },
            {
              id: "turn-2",
              state: "completed",
              items: [
                {
                  id: "agent-2",
                  kind: "agentMessage",
                  state: "completed",
                  text: "第二轮回复",
                },
              ],
            },
          ],
        }}
      />,
    );

    const firstTurnProcess = screen.getAllByRole("region", {
      name: "工作过程",
    })[0];
    fireEvent.click(within(firstTurnProcess).getByRole("button"));
    fireEvent.click(
      within(firstTurnProcess).getByRole("button", { name: /图片已生成/ }),
    );
    expect(
      await screen.findByRole("img", { name: "第一轮图片" }),
    ).toBeVisible();
    expect(
      document.querySelector(".message-agentMessage .generated-image-preview"),
    ).toBeNull();
  });

  it("shows the full launcher input and preserves the same rerun prompt", () => {
    const composed = `Selected values:
- 报告形态: Alpha机会地图

User task:
分析人形机器人`;
    render(
      <ConversationTimeline
        interactions={[]}
        onHistoricalRerun={vi.fn(async () => undefined)}
        onRespond={vi.fn()}
        thread={{
          id: "thread-quickstart",
          name: null,
          preview: "分析人形机器人",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          threadSource: "catalyst:quickstart:industry-research-report",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: composed,
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(document.body).toHaveTextContent("分析人形机器人");
    expect(document.body).toHaveTextContent("Selected values:");
    expect(document.body).toHaveTextContent("报告形态: Alpha机会地图");
    fireEvent.click(screen.getByRole("button", { name: "编辑并重新执行" }));
    expect(screen.getByRole("textbox", { name: "消息内容" })).toHaveValue(
      composed,
    );
  });

  it("keeps the first Selected Channel Home user message unmodified", () => {
    const composed = `Selected values:
- 报告形态: Alpha机会地图

User task:
分析人形机器人`;
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-home",
          name: null,
          preview: "分析人形机器人",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          threadSource: "catalyst:selected-channel:home",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: composed,
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(document.body).toHaveTextContent("Selected values:");
    expect(document.body).toHaveTextContent("报告形态: Alpha机会地图");
    expect(document.body).toHaveTextContent("User task:");
    expect(document.body).toHaveTextContent("分析人形机器人");
  });

  it("keeps the first PPT Pro requirement visible and unmodified", () => {
    const requirement =
      "应用场景：投委会汇报\n突出重点：竞争格局\n其他要求：保留完整需求";
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-ppt",
          name: null,
          preview: "投委会汇报",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          threadSource: "catalyst:ppt-pro",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: requirement,
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(document.body).toHaveTextContent("应用场景：投委会汇报");
    expect(document.body).toHaveTextContent("突出重点：竞争格局");
    expect(document.body).toHaveTextContent("其他要求：保留完整需求");
  });

  it("does not render reasoning content when the privacy setting is disabled", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        showReasoning={false}
        thread={{
          id: "thread-1",
          name: null,
          preview: "safe",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "reasoning-1",
                  kind: "reasoning",
                  state: "completed",
                  reasoningSummary: ["DO_NOT_RENDER_REASONING"],
                  reasoningContent: ["DO_NOT_RENDER_DETAILS"],
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "visible answer",
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("visible answer")).toBeVisible();
    expect(document.body).not.toHaveTextContent("DO_NOT_RENDER_REASONING");
    expect(document.body).not.toHaveTextContent("DO_NOT_RENDER_DETAILS");
  });

  it("folds the process summary above the final answer and hides raw output by default", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-process",
          name: null,
          preview: "process",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-process",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "分析公司",
                },
                {
                  id: "tool-1",
                  kind: "commandExecution",
                  state: "completed",
                  command: "python private.py",
                  output: "RAW_PRIVATE_OUTPUT",
                },
                {
                  id: "reasoning-1",
                  kind: "reasoning",
                  state: "completed",
                  reasoningSummary: [
                    "业务接近度优先于地域。",
                    "样本存在主题溢价。",
                  ],
                  reasoningContent: ["FULL_REASONING"],
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "最终结论",
                },
              ],
            },
          ],
        }}
      />,
    );

    const process = screen.getByRole("region", { name: "工作过程" });
    const answer = screen.getByText("最终结论").closest("article");
    expect(process).toBeVisible();
    expect(
      screen.getByRole("button", { name: /已完成 · 1 个操作/ }),
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent("业务接近度优先于地域。");
    expect(document.body).not.toHaveTextContent("RAW_PRIVATE_OUTPUT");
    expect(document.body).not.toHaveTextContent("FULL_REASONING");
    // Redesign: the folded work-process summary sits ABOVE the final reply (reply below the line),
    // so the process region precedes the answer in document order.
    expect(answer!.compareDocumentPosition(process)).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
    expect(screen.getAllByText("最终结论")).toHaveLength(1);
  });

  it("keeps a completed thinking-only process clickable when reasoning text is hidden", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        showReasoning={false}
        thread={{
          id: "thread-thinking",
          name: null,
          preview: "thinking",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-thinking",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "想一下",
                },
                {
                  id: "reasoning-1",
                  kind: "reasoning",
                  state: "completed",
                  reasoningSummary: ["PRIVATE_SUMMARY"],
                  reasoningContent: ["PRIVATE_REASONING"],
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "结果",
                },
              ],
            },
          ],
        }}
      />,
    );

    const summary = screen.getByRole("button", { name: "已完成" });
    expect(summary).toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByText("思考完成")).toBeVisible();
    expect(document.body).not.toHaveTextContent("PRIVATE_SUMMARY");
    expect(document.body).not.toHaveTextContent("PRIVATE_REASONING");
  });

  it("streams in-progress agent narration as the stable response instead of process text", () => {
    const rawMessage =
      "I'll start by reading the skill's reference files to follow the proper workflow.";
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-active-narration",
          name: null,
          preview: "active narration",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-active-narration",
              state: "inProgress",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "分析公司",
                },
                {
                  id: "reasoning-before-output",
                  kind: "reasoning",
                  state: "streaming",
                },
                {
                  id: "agent-progress-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: rawMessage,
                },
              ],
            },
          ],
        }}
      />,
    );

    const response = document.querySelector(".message-agentMessage");
    const process = screen.getByRole("region", { name: "工作过程" });
    expect(response).toHaveTextContent(rawMessage);
    expect(response!.compareDocumentPosition(process)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(process).toHaveTextContent("正在输出");
    expect(screen.queryByRole("button", { name: /技术详情/ })).toBeNull();
  });

  it("keeps every agent narration and places the live status after the latest reply", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-narration-order",
          name: null,
          preview: "narration order",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-narration-order",
              state: "inProgress",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "调研电脑市场",
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "我先补充市场资料。",
                },
                {
                  id: "search-1",
                  kind: "webSearch",
                  state: "completed",
                  webSearchQueries: ["电脑市场"],
                },
                {
                  id: "agent-2",
                  kind: "agentMessage",
                  state: "streaming",
                  text: "接下来整理关键数据。",
                },
                {
                  id: "command-1",
                  kind: "commandExecution",
                  state: "streaming",
                  command: "pwsh -Command Get-ChildItem",
                },
              ],
            },
          ],
        }}
      />,
    );

    const firstReply = screen.getByText("我先补充市场资料。");
    const latestReply = screen.getByText("接下来整理关键数据。");
    const processes = screen.getAllByRole("region", { name: "工作过程" });
    const process = processes.at(-1)!;
    expect(firstReply).toBeVisible();
    expect(latestReply).toBeVisible();
    expect(processes).toHaveLength(2);
    expect(process).toHaveTextContent("正在运行 PowerShell");
    expect(
      latestReply.compareDocumentPosition(process) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("keeps each historical process segment directly below its agent narration", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-segmented-process",
          name: null,
          preview: "segmented process",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-segmented-process",
              state: "inProgress",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "调研电脑市场",
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "先读取研究规范。",
                },
                {
                  id: "command-1",
                  kind: "commandExecution",
                  state: "completed",
                  command: "Get-Content SKILL.md",
                },
                {
                  id: "agent-2",
                  kind: "agentMessage",
                  state: "completed",
                  text: "接下来搜索市场资料。",
                },
                {
                  id: "search-1",
                  kind: "webSearch",
                  state: "completed",
                  webSearchQueries: ["电脑市场"],
                },
                { id: "reasoning-1", kind: "reasoning", state: "streaming" },
              ],
            },
          ],
        }}
      />,
    );

    const firstReply = screen.getByText("先读取研究规范。").closest("article")!;
    const secondReply = screen
      .getByText("接下来搜索市场资料。")
      .closest("article")!;
    const processes = screen.getAllByRole("region", { name: "工作过程" });
    expect(processes).toHaveLength(2);
    expect(
      firstReply.compareDocumentPosition(processes[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      processes[0]!.compareDocumentPosition(secondReply) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      secondReply.compareDocumentPosition(processes[1]!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(processes[0]).toHaveTextContent("已完成");
    expect(processes[1]).toHaveTextContent("正在思考");
  });

  it("does not render an empty work-process section for a simple answer", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-simple",
          name: null,
          preview: "simple",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-simple",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "你好",
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "你好",
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(screen.queryByRole("region", { name: "工作过程" })).toBeNull();
  });

  it("shows immediate work-process feedback for an optimistic Turn", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        optimisticPrompt="分析优刻得"
      />,
    );

    expect(screen.getByTestId("optimistic-user-message")).toBeVisible();
    expect(screen.getByRole("region", { name: "工作过程" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在思考");
    expect(screen.queryByLabelText("Cata 正在处理")).toBeNull();
  });

  it("keeps thinking feedback after the optimistic prompt becomes authoritative", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        optimisticPrompt="分析优刻得"
        thread={{
          id: "thread-1",
          name: null,
          preview: "分析优刻得",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              startedAt: Math.floor(Date.now() / 1_000),
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "分析优刻得",
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(screen.queryByTestId("optimistic-user-message")).toBeNull();
    expect(screen.getAllByRole("region", { name: "工作过程" })).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("正在思考");
  });

  it("does not duplicate thinking feedback after a process item arrives", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "分析优刻得",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "分析优刻得",
                },
                { id: "reasoning-1", kind: "reasoning", state: "streaming" },
              ],
            },
          ],
        }}
      />,
    );

    expect(screen.getAllByRole("region", { name: "工作过程" })).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("正在思考");
  });

  it("moves the completed duration into the persistent work-process summary", () => {
    const completedAtSeconds = Math.floor(
      new Date(2026, 6, 18, 1, 2, 3).getTime() / 1000,
    );
    render(
      <ConversationTimeline
        interactions={[]}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "hello",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              durationMs: 6_123,
              completedAt: completedAtSeconds,
              items: [
                {
                  id: "command-1",
                  kind: "commandExecution",
                  state: "completed",
                  command: "pnpm build",
                },
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "done",
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(screen.queryByText("Worked 0:06")).toBeNull();
    expect(
      screen.getByRole("button", { name: /已完成 · 1 个操作 · 6 秒/ }),
    ).toBeVisible();
  });

  it("cards the files the turn's reply linked and exposes preview and download", () => {
    const onOpen = vi.fn();
    const onDownload = vi.fn(async () => ({ status: "saved" }));
    const artifact = {
      id: "artifact-1",
      digest: "a".repeat(64),
      name: "report.docx",
      size: 42,
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      materializedPath:
        "/app-data/artifacts/thread-1/turn-1/artifact-1/report.docx",
      sourceRelativePath: "reports/report.docx",
      captureKind: "autoCreated" as const,
      completionStatus: "complete" as const,
      createdAt: 10,
      finalizedAt: 11,
      provenance: {
        threadId: "thread-1",
        turnId: "turn-1",
        quickstartId: null,
        configVersion: null,
        skillReleases: [],
      },
    };
    const { container } = render(
      <ConversationTimeline
        artifacts={[artifact]}
        interactions={[]}
        onDownloadArtifact={onDownload}
        onOpenFilePath={onOpen}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-1",
          name: null,
          preview: "done",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text: "写好了 [report.docx](D:/workspace/reports/report.docx)",
                },
              ],
            },
          ],
        }}
      />,
    );
    expect(screen.getByRole("region", { name: "交付文件 1 个" })).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "预览产物 report.docx" }),
    );
    // The live file at the linked path, not the turn's frozen capture of it.
    expect(onOpen).toHaveBeenCalledWith("D:/workspace/reports/report.docx");
    fireEvent.click(screen.getByRole("button", { name: "下载 report.docx" }));
    expect(onDownload).toHaveBeenCalledWith(artifact);
    expect(
      container.querySelector(
        '.turn-artifact-icon .file-type-icon[data-file-icon="word"]',
      ),
    ).toBeVisible();
  });

  it("cards exactly what the reply linked, whatever the file type", () => {
    const artifacts = [
      artifactResource("excel", "model.xlsx", "application/octet-stream"),
      artifactResource("powerpoint", "deck.pptx", "application/octet-stream"),
      artifactResource("html", "report.html", "text/html"),
      artifactResource("pdf", "filing.pdf", "application/pdf"),
      artifactResource("markdown", "evidence.md", "text/markdown"),
      artifactResource("image", "chart.png", "image/png"),
      artifactResource("other", "sources.json", "application/json"),
    ];

    render(
      <ConversationTimeline
        artifacts={artifacts}
        interactions={[]}
        onRespond={vi.fn()}
        surface="main"
        thread={{
          id: "thread-1",
          name: null,
          preview: "done",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "agent-1",
                  kind: "agentMessage",
                  state: "completed",
                  text:
                    "交付 [model.xlsx](D:/workspace/reports/model.xlsx)" +
                    " 与来源台账 [sources.json](D:/workspace/reports/sources.json)",
                },
              ],
            },
          ],
        }}
      />,
    );

    // base_instructions makes the model link finished files and leave the rest alone, so file type
    // no longer votes: a linked json is a deliverable, an unlinked pptx is not.
    expect(screen.getByRole("region", { name: "交付文件 2 个" })).toBeVisible();
    for (const name of ["model.xlsx", "sources.json"]) {
      expect(
        screen.getByRole("button", { name: `预览产物 ${name}` }),
      ).toBeVisible();
    }
    for (const name of [
      "deck.pptx",
      "report.html",
      "filing.pdf",
      "evidence.md",
      "chart.png",
    ]) {
      expect(
        screen.queryByRole("button", { name: `预览产物 ${name}` }),
      ).not.toBeInTheDocument();
    }
    // Nothing is folded away any more, so there is no "show all" escape hatch to offer.
    expect(
      screen.queryByRole("button", { name: /显示全部/ }),
    ).not.toBeInTheDocument();
  });

  it("edits a historical user message with immediate pending feedback", async () => {
    let finish!: () => void;
    const onHistoricalRerun = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <ConversationTimeline
        interactions={[]}
        onHistoricalRerun={onHistoricalRerun}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "original",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "failed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "original",
                },
              ],
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑并重新执行" }));
    fireEvent.change(screen.getByRole("textbox", { name: "消息内容" }), {
      target: { value: "edited" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建副本并执行" }));

    expect(onHistoricalRerun).toHaveBeenCalledWith("user-1", "edited");
    expect(screen.getByRole("status")).toHaveTextContent("正在创建副本…");
    finish();
  });

  it("disables rerun controls for an in-progress target Turn", () => {
    render(
      <ConversationTimeline
        interactions={[]}
        onHistoricalRerun={vi.fn()}
        onRespond={vi.fn()}
        thread={{
          id: "thread-1",
          name: null,
          preview: "active",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "inProgress",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "active",
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(
      screen.getAllByRole("button", { name: "编辑并重新执行" }).at(-1),
    ).toBeDisabled();
    expect(
      screen.getAllByRole("button", { name: "从此处重新执行" }).at(-1),
    ).toBeDisabled();
  });

  it("disables every historical action for a pending source and reenables after failure", () => {
    const thread = {
      id: "source",
      name: null,
      preview: "one",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "D:/workspace",
      turns: [1, 2].map((index) => ({
        id: `turn-${index}`,
        state: "completed" as const,
        items: [
          {
            id: `user-${index}`,
            kind: "userMessage" as const,
            state: "completed" as const,
            text: `prompt ${index}`,
          },
        ],
      })),
    };
    const props = {
      interactions: [],
      onHistoricalRerun: vi.fn(async () => undefined),
      onRespond: vi.fn(),
      thread,
    };
    const { rerender } = render(
      <ConversationTimeline
        {...props}
        historyRerunStatus={{ phase: "reading", forkThreadId: "fork-id" }}
      />,
    );

    expect(
      screen
        .getAllByRole<HTMLButtonElement>("button", { name: "编辑并重新执行" })
        .every((button) => button.disabled),
    ).toBe(true);
    expect(
      screen
        .getAllByRole<HTMLButtonElement>("button", { name: "从此处重新执行" })
        .every((button) => button.disabled),
    ).toBe(true);

    rerender(
      <ConversationTimeline
        {...props}
        historyRerunStatus={{
          phase: "starting",
          forkThreadId: "fork-id",
          failure: {
            status: 503,
            code: "turn_start_failed",
            message: "Turn start failed.",
            action: null,
            retryable: null,
            diagnostic: null,
          },
        }}
      />,
    );
    expect(
      screen
        .getAllByRole<HTMLButtonElement>("button", { name: "编辑并重新执行" })
        .every((button) => !button.disabled),
    ).toBe(true);
  });

  it("renders one structured history rerun failure without a generic catch alert", async () => {
    const props = {
      interactions: [],
      onHistoricalRerun: vi.fn(async () => {
        throw new Error("raw private failure");
      }),
      onRespond: vi.fn(),
    };
    const { rerender } = render(
      <ConversationTimeline
        {...props}
        thread={{
          id: "source",
          name: null,
          preview: "prompt",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [
            {
              id: "turn-1",
              state: "completed",
              items: [
                {
                  id: "user-1",
                  kind: "userMessage",
                  state: "completed",
                  text: "prompt",
                },
              ],
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "从此处重新执行" }));
    fireEvent.click(screen.getByRole("button", { name: "确认重新执行" }));
    await waitFor(() => expect(props.onHistoricalRerun).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("raw private failure")).toBeNull();

    rerender(
      <ConversationTimeline
        {...props}
        historyRerunStatus={{
          phase: "forking",
          failure: {
            status: 503,
            code: "history_fork_failed",
            message: "无法创建历史副本。",
            action: "请重试。",
            retryable: true,
            diagnostic: null,
          },
        }}
        thread={{
          id: "source",
          name: null,
          preview: "prompt",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [],
        }}
      />,
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "history_fork_failed",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("无法创建历史副本");
  });
});
