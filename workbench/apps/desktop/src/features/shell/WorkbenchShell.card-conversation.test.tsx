// Core UI integration: feed cards -> recent picker / rail drops -> preserved conversation drafts.
// Synthetic feed and shell bindings; jsdom only, no backend, Runtime, account data or model requests.
// Trigger: card context, shell draft routing, rail targets or Composer drop changes.
// Run: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.card-conversation.test.tsx
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialWorkbenchState } from "../../state/workbench-store";
import { WorkbenchShell } from "./WorkbenchShell";
import {
  readyModelState,
  selectedChannelBinding,
  selectedChannelConversation,
  selectedChannelLoader,
  shellBindings,
} from "./WorkbenchShell.test-fixtures";
import { sampleEvent } from "../home-feed/home-feed.test-fixtures";
import { CARD_CONTEXT_MIME } from "../card-conversation/CardConversationContext";
import type { ConversationBinding } from "../conversation/binding";
import type { ThreadResource } from "../../local-backend/contracts";

const event = sampleEvent();
const threads: Record<string, ThreadResource> = Object.fromEntries(
  (
    [
      ["old", "较早对话", 1_780_000_000],
      ["recent", "最近对话", 1_790_000_000_000],
    ] as const
  ).map(([id, name, recencyAt]) => [
    id,
    {
      id,
      name,
      recencyAt,
      turns: [],
      preview: "",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/fixture",
    },
  ]),
);

function setup(launchFailure?: Error) {
  const selectedChannel = selectedChannelBinding();
  selectedChannel.home.actions.readFeed = vi.fn(async () => ({
    revision: 1,
    events: [event],
    status: "ready" as const,
    failure: null,
    updatedAtMs: Date.now(),
    sourceWarnings: [],
    flash: { items: [], updatedAtMs: null, failure: null },
  }));
  const startTurn = vi.fn(async () => {});
  const launch = vi.fn<ConversationBinding["actions"]["launch"]>(async () => {
    if (launchFailure) throw launchFailure;
  });
  const sourceConversation = selectedChannelConversation();
  sourceConversation.models.push({ ...sourceConversation.models[0], modelId: "deepseek/deepseek-flash" });
  function Harness() {
    const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
    const [draftThread, setDraftThread] = useState(true);
    const [launched, setLaunched] = useState(false);
    const visibleThreads = launched ? {
      ...threads,
      research: { ...threads.recent, id: "research", name: "新闻研究", threadSource: "catalyst:standard" },
    } : threads;
    return (
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            threads: visibleThreads,
            threadOrder: launched ? ["research", "old", "recent"] : ["old", "recent"],
            activeThreadId,
          },
          draftThread,
          {
            conversation: {
              selectThread: (id) => {
                setActiveThreadId(id);
                setDraftThread(false);
              },
              newThread: () => {
                setActiveThreadId(null);
                setDraftThread(true);
              },
              send: startTurn,
              launch: async (origin, input) => {
                await launch(origin, input);
                setLaunched(true);
                setActiveThreadId("research");
                setDraftThread(false);
              },
            },
          },
        )}
        draftThread={draftThread}
        selectedChannel={selectedChannel}
        selectedChannelConversation={sourceConversation}
        loadSelectedChannelFeature={selectedChannelLoader}
      />
    );
  }
  const view = render(<Harness />);
  const card = async () =>
    (
      await screen.findByRole("button", { name: `阅读：${event.title}` })
    ).closest("article")!;
  return { ...view, card, startTurn, selectedChannel, launch };
}
function transfer() {
  const values = new Map<string, string>();
  return {
    get types() {
      return [...values.keys()];
    },
    files: [],
    effectAllowed: "none",
    dropEffect: "none",
    setData: (type: string, value: string) => values.set(type, value),
    getData: (type: string) => values.get(type) ?? "",
  };
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("card conversation routing", () => {
  it.each(["继续研究", "生成速读"])("%s starts an ordinary task and opens the main conversation", async action => {
    const app = setup();
    fireEvent.click(await screen.findByRole("button", { name: event.title }));
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(app.launch).toHaveBeenCalledExactlyOnceWith(
      { type: "standard" },
      expect.objectContaining({ modelId: "deepseek/deepseek-flash", prompt: expect.stringContaining(event.sources[0].url) }),
    ));
    expect(await screen.findByRole("treeitem", { name: "新闻研究" })).toBeVisible();
    expect(screen.getByLabelText("发送消息")).toBeVisible();
    expect(app.selectedChannel.home.actions.start).not.toHaveBeenCalled();
    expect(app.selectedChannel.home.actions.load).not.toHaveBeenCalled();
    expect(screen.queryByRole("tab", { name: "研究对话" })).toBeNull();
  });

  it("preserves the article detail when ordinary launch fails", async () => {
    const app = setup(new Error("offline"));
    fireEvent.click(await screen.findByRole("button", { name: event.title }));
    fireEvent.click(screen.getByRole("button", { name: "继续研究" }));
    await waitFor(() => expect(app.launch).toHaveBeenCalledOnce());
    expect(screen.getByRole("region", { name: "事件详情" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "继续研究" })).toBeEnabled());
    expect(screen.queryByRole("treeitem", { name: "新闻研究" })).toBeNull();
  });

  it("sorts recent conversations, searches, and adds every source without overwriting the target draft", async () => {
    const app = setup();
    await app.card();
    fireEvent.click(screen.getByRole("button", { name: "较早对话" }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "已有问题" },
    });
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    fireEvent.contextMenu(await app.card(), { clientX: 300, clientY: 200 });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "发送到对话…" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "发送到对话" });
    const recent = within(dialog).getByLabelText("最近对话");
    expect(
      within(recent)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      expect.stringContaining("最近对话"),
      expect.stringContaining("较早对话"),
    ]);
    fireEvent.change(within(dialog).getByLabelText("搜索目标对话"), {
      target: { value: "较早" },
    });
    expect(within(recent).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(recent).getByRole("button", { name: /较早对话/ }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText("发送消息")).toHaveValue("已有问题");
    await waitFor(() => expect(screen.getByLabelText("发送消息")).toHaveFocus());
    const quote = screen.getByLabelText("已引用内容");
    for (const source of event.sources)
      expect(quote.textContent).toContain(source.url);
    expect(quote.textContent).toContain(event.analysis!.summary);
    expect(app.startTurn).not.toHaveBeenCalled();
    expect(app.selectedChannel.home.actions.start).not.toHaveBeenCalled();
  });

  it("drops onto new-task and existing-thread targets, keeps the new draft, and deduplicates repeat drops", async () => {
    const app = setup();
    const card = await app.card();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "新对话问题" },
    });
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    const dataTransfer = transfer();
    fireEvent.dragStart(card, { dataTransfer });
    expect(dataTransfer.types).toContain(CARD_CONTEXT_MIME);
    const newTask = screen.getByRole("button", { name: "新建任务" });
    fireEvent.dragOver(newTask, { dataTransfer });
    expect(newTask).toHaveAttribute("data-card-drop-active", "true");
    fireEvent.drop(newTask, { dataTransfer });
    expect(screen.getByLabelText("发送消息")).toHaveValue("新对话问题");
    expect(screen.getByLabelText("已引用内容").textContent).toContain(
      event.title,
    );
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    fireEvent.dragStart(await app.card(), { dataTransfer });
    const row = screen.getByRole("treeitem", { name: "最近对话" });
    fireEvent.dragOver(row, { dataTransfer });
    expect(row).toHaveAttribute("data-card-drop-active", "true");
    fireEvent.drop(row, { dataTransfer });
    expect(screen.getByLabelText("发送消息")).toHaveValue("");
    expect(screen.getByLabelText("已引用内容").textContent).toContain(
      event.title,
    );
    // Verify the Composer consumer also accepts a distinct source and deduplicates it.
    fireEvent.dragStart(card.querySelector("li")!, { dataTransfer });
    const composer = screen.getByLabelText("发送消息").closest("form")!;
    fireEvent.drop(composer, { dataTransfer });
    expect(
      within(screen.getByLabelText("已引用内容")).getAllByRole("button", {
        name: /移除引用/,
      }),
    ).toHaveLength(2);
    fireEvent.drop(composer, { dataTransfer });
    expect(
      within(screen.getByLabelText("已引用内容")).getAllByRole("button", {
        name: /移除引用/,
      }),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(screen.getByLabelText("发送消息")).toHaveValue("新对话问题");
  });

  it("supports keyboard menus and cancellation without creating a conversation", async () => {
    const app = setup();
    const card = await app.card();
    card.focus();
    fireEvent.keyDown(card, { key: "F10", shiftKey: true });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "发送到对话…" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "发送到对话" });
    fireEvent.change(within(dialog).getByLabelText("搜索目标对话"), {
      target: { value: "不存在" },
    });
    expect(within(dialog).getByText("没有找到匹配的对话")).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭对话选择" }),
    );
    await waitFor(() => expect(card).toHaveFocus());
    expect(app.selectedChannel.home.actions.start).not.toHaveBeenCalled();
  });
});
