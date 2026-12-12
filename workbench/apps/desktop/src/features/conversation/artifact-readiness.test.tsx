import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadResource, TurnState } from "../../local-backend/contracts";
import { ConversationTimeline } from "./ConversationTimeline";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("waits for native turn completion before making a completed message's snapshot available", () => {
  vi.stubGlobal("catalystDesktop", { evidence: { resolve: vi.fn() } });
  const item = {
    id: "answer",
    kind: "agentMessage" as const,
    state: "completed" as const,
    text:
      "```cata-evidence\n" +
      JSON.stringify({
        version: 1,
        title: "Financial source",
        source: { type: "artifact", path: "facts.csv", digest: "a".repeat(64) },
      }) +
      "\n```",
  };
  const timeline = (state: TurnState) => {
    const thread: ThreadResource = {
      id: "thread",
      name: null,
      preview: "",
      ephemeral: false,
      modelProvider: "test",
      cwd: "/fixture",
      turns: [{ id: "turn", state, items: [item] }],
    };
    return (
      <ConversationTimeline
        thread={thread}
        interactions={[]}
        onRespond={vi.fn()}
        onOpenFilePath={vi.fn()}
        surface="main"
      />
    );
  };
  const view = render(timeline("inProgress"));
  fireEvent.click(screen.getByRole("button", { name: /来源 1 份/ }));
  expect(screen.getByRole("button", { name: "查看原文" })).toBeDisabled();
  view.rerender(timeline("completed"));
  fireEvent.click(screen.getByRole("button", { name: /来源 1 份/ }));
  expect(screen.getByRole("button", { name: "查看原文" })).toBeEnabled();
  view.rerender(timeline("interrupted"));
  expect(
    screen.queryByRole("button", { name: "查看原文" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText("本轮快照不可用")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /来源 1 份/ }));
  expect(screen.getByRole("button", { name: "查看原文" })).toBeDisabled();
});
