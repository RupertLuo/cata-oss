// Core UI contract: every home card is transferable; nested sources keep their identity;
// drag tokens die with their account scope and disabled targets cannot accept them.
// Synthetic fixtures owned here, jsdom only; does not prove backend authority or native dragging.
// Run: pnpm --dir apps/desktop exec vitest run src/features/card-conversation/CardConversationContext.test.tsx
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  CardConversationProvider,
  useCardConversationDrop,
  useConversationCard,
} from "./CardConversationContext";
import { FeedCard } from "../home-feed/FeedCard";
import { FlashCarousel } from "../home-feed/FlashCarousel";
import { HomeTodoPanel, newFeedTodo } from "../home-feed/HomeTodoPanel";
import { sampleEvent } from "../home-feed/home-feed.test-fixtures";

function Target() {
  return <button {...useCardConversationDrop(null)}>拖到新对话</button>;
}
function Source() {
  const props = useConversationCard();
  return (
    <article {...props(() => ({ title: "测试材料", text: "测试正文" }))}>
      测试材料
    </article>
  );
}
function transfer() {
  const values = new Map<string, string>();
  return {
    get types() {
      return [...values.keys()];
    },
    setData: (key: string, value: string) => values.set(key, value),
    getData: (key: string) => values.get(key) ?? "",
  };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("supports lead, mini, grid, flash and todo cards without completing the todo", async () => {
  const onSend = vi.fn();
  const event = sampleEvent();
  const todo = newFeedTodo("待办卡片", "核对订单数据");
  const updateTodos = vi.fn();
  const { container } = render(
    <CardConversationProvider threads={[]} disabled={false} onSend={onSend}>
      {(["lead", "mini", "card"] as const).map((variant) => (
        <FeedCard
          key={variant}
          event={{ ...event, title: variant }}
          featured={variant === "lead"}
          variant={variant}
          saved={false}
          saving={false}
          onOpen={vi.fn()}
          onSave={vi.fn()}
        />
      ))}
      <FlashCarousel
        active={false}
        flash={{
          items: [{ ...event.sources[0], title: "快讯卡片", kind: "flash" }],
          updatedAtMs: 1,
          failure: null,
        }}
      />
      <HomeTodoPanel
        commands={{
          readTodos: async () => ({ revision: 1, items: [todo] }),
          updateTodos,
          aiCreateTodos: vi.fn(),
        }}
        onCountChange={vi.fn()}
      />
      <Target />
    </CardConversationProvider>,
  );
  await screen.findByText(todo.title);
  const cards = container.querySelectorAll(
    ".home-event, .home-live-story, .home-todo",
  );
  expect(cards).toHaveLength(5);
  for (const card of cards) {
    const dataTransfer = transfer();
    expect(card).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(screen.getByRole("button", { name: "拖到新对话" }), {
      dataTransfer,
    });
    fireEvent.dragEnd(card);
  }
  expect(onSend.mock.calls.map(([content]) => content.title)).toEqual([
    "lead",
    "mini",
    "card",
    "快讯卡片",
    "待办卡片",
  ]);
  expect(onSend.mock.lastCall?.[0].text).toContain("核对订单数据");
  expect(updateTodos).not.toHaveBeenCalled();
});

it("the menu on a nested source sends that source rather than its containing event", async () => {
  const onSend = vi.fn();
  const event = sampleEvent();
  render(
    <CardConversationProvider threads={[]} disabled={false} onSend={onSend}>
      <FeedCard
        event={event}
        featured
        saved={false}
        saving={false}
        onOpen={vi.fn()}
        onSave={vi.fn()}
      />
    </CardConversationProvider>,
  );
  fireEvent.click(screen.getByText("展开相关报道"));
  fireEvent.contextMenu(screen.getByText(event.sources[0].title));
  fireEvent.click(await screen.findByRole("menuitem", { name: "发送到对话…" }));
  const dialog = await screen.findByRole("dialog", { name: "发送到对话" });
  fireEvent.click(within(dialog).getByRole("button", { name: "新建对话" }));
  expect(onSend).toHaveBeenCalledWith(
    expect.objectContaining({
      title: event.sources[0].title,
      text: expect.stringContaining(event.sources[0].url),
    }),
    null,
  );
  expect(onSend.mock.lastCall?.[0].text).not.toContain(event.sources[1].url);
});

it("records card-to-conversation success without sending card contents", async () => {
  const onTelemetry = vi.fn();
  render(
    <CardConversationProvider threads={[]} disabled={false} onSend={vi.fn()} onTelemetry={onTelemetry}>
      <Source />
    </CardConversationProvider>,
  );
  fireEvent.contextMenu(screen.getByText("测试材料"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "发送到对话…" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "发送到对话" })).getByRole("button", { name: "新建对话" }));
  expect(onTelemetry).toHaveBeenCalledWith(expect.objectContaining({
    action: "context_submitted", success: true, durationMs: expect.any(Number),
  }));
  expect(onTelemetry.mock.lastCall?.[0]).not.toHaveProperty("text");
});

it("records cancellation when the card target dialog is closed", async () => {
  const onTelemetry = vi.fn();
  render(
    <CardConversationProvider threads={[]} disabled={false} onSend={vi.fn()} onTelemetry={onTelemetry}>
      <Source />
    </CardConversationProvider>,
  );
  fireEvent.contextMenu(screen.getByText("测试材料"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "发送到对话…" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "发送到对话" })).getByRole("button", { name: "关闭对话选择" }));
  expect(onTelemetry).toHaveBeenCalledWith(expect.objectContaining({ action: "context_cancelled", success: false }));
});

it("rejects old-scope drags and disables card interactions when unavailable", () => {
  const onSend = vi.fn();
  const ui = (key: string, disabled: boolean) => (
    <CardConversationProvider
      key={key}
      threads={[]}
      disabled={disabled}
      onSend={onSend}
    >
      <Source />
      <Target />
    </CardConversationProvider>
  );
  const view = render(ui("account-a", false));
  const dataTransfer = transfer();
  fireEvent.dragStart(screen.getByText("测试材料"), { dataTransfer });
  view.rerender(ui("account-b", false));
  fireEvent.drop(screen.getByRole("button", { name: "拖到新对话" }), {
    dataTransfer,
  });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.dragStart(screen.getByText("测试材料"), { dataTransfer });
  view.rerender(ui("account-b", true));
  expect(screen.getByText("测试材料")).toHaveAttribute("draggable", "false");
  fireEvent.drop(screen.getByRole("button", { name: "拖到新对话" }), {
    dataTransfer,
  });
  fireEvent.contextMenu(screen.getByText("测试材料"));
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});

it("dismisses success feedback three seconds after the most recent drop, including the same card", () => {
  vi.useFakeTimers();
  render(
    <CardConversationProvider threads={[]} disabled={false} onSend={vi.fn()}>
      <Source />
      <Target />
    </CardConversationProvider>,
  );
  const drop = () => {
    const dataTransfer = transfer();
    fireEvent.dragStart(screen.getByText("测试材料"), { dataTransfer });
    fireEvent.drop(screen.getByRole("button", { name: "拖到新对话" }), {
      dataTransfer,
    });
    fireEvent.dragEnd(screen.getByText("测试材料"));
  };
  drop();
  expect(screen.getByRole("status")).toHaveTextContent(
    "已将「测试材料」加入新对话",
  );
  act(() => vi.advanceTimersByTime(2000));
  drop();
  act(() => vi.advanceTimersByTime(2000));
  expect(screen.getByRole("status")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});
