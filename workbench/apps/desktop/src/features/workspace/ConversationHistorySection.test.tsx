import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Zap } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";

import { ConversationHistorySection } from "./ConversationHistorySection";

afterEach(cleanup);

it("toggles history from the launcher row and opens the page", () => {
  const onOpen = vi.fn();
  render(
    <ConversationHistorySection
      defaultExpanded={false}
      history={{ all: ["one"], collapsed: ["one"], remaining: 0 }}
      icon={Zap}
      label="快速启动"
      onOpen={onOpen}
      renderRow={(threadId) => <button key={threadId}>{threadId}</button>}
    />,
  );

  const launcher = screen.getByRole("button", { name: "打开快速启动" });
  expect(launcher).toHaveAttribute("aria-expanded", "false");

  fireEvent.click(launcher);
  expect(onOpen).toHaveBeenCalledOnce();
  expect(launcher).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "one" })).toBeVisible();

  fireEvent.click(launcher);
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(launcher).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: "one" })).not.toBeInTheDocument();
});

it("keeps history collapsed across rerenders and expands when a conversation is added", () => {
  const section = (ids: string[]) => (
    <ConversationHistorySection
      expandOnHistoryChange
      history={{ all: ids, collapsed: ids, remaining: 0 }}
      icon={Zap}
      label="快速启动"
      onOpen={vi.fn()}
      renderRow={(threadId) => <button key={threadId}>{threadId}</button>}
    />
  );
  const { rerender } = render(section(["one"]));

  const launcher = screen.getByRole("button", { name: "打开快速启动" });
  fireEvent.click(launcher);
  expect(launcher).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: "one" })).not.toBeInTheDocument();

  rerender(section(["one"]));
  expect(launcher).toHaveAttribute("aria-expanded", "false");

  rerender(section(["one", "two"]));
  expect(launcher).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "one" })).toBeVisible();
  expect(screen.getByRole("button", { name: "two" })).toBeVisible();

  fireEvent.click(launcher);
  expect(launcher).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: "two" })).not.toBeInTheDocument();
});

it("shows five rows until expanded and resets when collapsed", () => {
  const ids = Array.from({ length: 7 }, (_, index) => `thread-${index + 1}`);
  render(
    <ConversationHistorySection
      history={{ all: ids, collapsed: ids.slice(0, 5), remaining: 2 }}
      icon={Zap}
      label="快速启动"
      onOpen={vi.fn()}
      renderRow={(threadId) => <button key={threadId}>{threadId}</button>}
    />,
  );

  expect(screen.getByRole("button", { name: "thread-5" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "thread-6" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "展开更多 (2)" }));
  expect(screen.getByRole("button", { name: "thread-7" })).toBeVisible();

  const launcher = screen.getByRole("button", { name: "打开快速启动" });
  fireEvent.click(launcher);
  fireEvent.click(launcher);
  expect(screen.queryByRole("button", { name: "thread-6" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "展开更多 (2)" })).toBeVisible();
});

// The sheen exists to catch the eye, so it splits the visible label into fragments.
// The accessible name has to survive that split intact: a screen reader should still
// announce one launcher called "打开PPT Pro", not the pieces it is drawn from.
it("decorates the visible label without changing the accessible name", () => {
  render(
    <ConversationHistorySection
      history={{ all: [], collapsed: [], remaining: 0 }}
      icon={Zap}
      label="PPT Pro"
      labelContent={<>PPT <span className="metal-word">Pro</span></>}
      onOpen={vi.fn()}
      renderRow={() => null}
    />,
  );

  const launcher = screen.getByRole("button", { name: "打开PPT Pro" });
  expect(launcher).toHaveTextContent("PPT Pro");
  expect(launcher.querySelector(".metal-word")?.textContent).toBe("Pro");
});
