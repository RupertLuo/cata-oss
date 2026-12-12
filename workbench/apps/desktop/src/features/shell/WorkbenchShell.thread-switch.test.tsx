// Core regression: thread switching and retained draft/selection behavior.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.thread-switch.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import { WorkbenchShell } from "./WorkbenchShell";
// Boundary: Renderer integration coverage for conversation thread-switch commits.

import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initialWorkbenchState } from "../../state/workbench-store";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

const conversationRegionThreads = vi.hoisted(() => [] as Array<string | null>);

vi.mock("./ConversationMainRegion", () => ({
  ConversationMainRegion: ({
    workspaceProps,
  }: {
    workspaceProps: { thread?: { id: string } };
  }) => {
    conversationRegionThreads.push(workspaceProps.thread?.id ?? null);
    return <div data-testid="conversation-region" />;
  },
}));

afterEach(() => {
  cleanup();
  conversationRegionThreads.length = 0;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("WorkbenchShell thread switching", () => {
  it("retains the current conversation when reselected after visiting another page", () => {
    render(<WorkbenchShell {...shellBindings({
      ...initialWorkbenchState(),
      ...readyModelState,
      rootState: "ready",
      activeThreadId: "thread-1",
      threadOrder: ["thread-1"],
      threads: {
        "thread-1": {
          id: "thread-1",
          name: "First conversation",
          preview: "First answer",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "D:/workspace",
          turns: [],
        },
      },
    })} />);
    const region = screen.getByTestId("conversation-region");
    fireEvent.click(screen.getByRole("button", { name: "First conversation" }));
    expect(screen.getByTestId("conversation-region")).toBe(region);

    fireEvent.click(screen.getByRole("button", { name: "技能库" }));
    expect(region).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "First conversation" }));
    expect(screen.getByTestId("conversation-region")).toBe(region);
    expect(region).toBeVisible();
  });

  it("does not commit the previous conversation again before showing the selected thread", () => {
    function Harness() {
      const [activeThreadId, setActiveThreadId] = useState("thread-1");
      return (
        <WorkbenchShell
          {...shellBindings(
            {
              ...initialWorkbenchState(),
              ...readyModelState,
              rootState: "ready",
              activeThreadId,
              threadOrder: ["thread-1", "thread-2"],
              threads: {
                "thread-1": {
                  id: "thread-1",
                  name: "First conversation",
                  preview: "First answer",
                  ephemeral: false,
                  modelProvider: "catalyst",
                  cwd: "D:/workspace",
                  turns: [],
                },
                "thread-2": {
                  id: "thread-2",
                  name: "Second conversation",
                  preview: "Second answer",
                  ephemeral: false,
                  modelProvider: "catalyst",
                  cwd: "D:/workspace",
                  turns: [],
                },
              },
            },
            false,
            { conversation: { selectThread: setActiveThreadId } },
          )}
        />
      );
    }

    render(<Harness />);
    expect(conversationRegionThreads).toContain("thread-1");
    conversationRegionThreads.length = 0;

    fireEvent.click(
      screen.getByRole("button", { name: "Second conversation" }),
    );

    expect(conversationRegionThreads).toContain("thread-2");
    expect(conversationRegionThreads).not.toContain("thread-1");
  });

  it("does not commit the active conversation again before opening a new task", () => {
    function Harness() {
      const [draftThread, setDraftThread] = useState(false);
      return (
        <WorkbenchShell
          {...shellBindings(
            {
              ...initialWorkbenchState(),
              ...readyModelState,
              rootState: "ready",
              activeThreadId: "thread-1",
              threadOrder: ["thread-1"],
              threads: {
                "thread-1": {
                  id: "thread-1",
                  name: "First conversation",
                  preview: "First answer",
                  ephemeral: false,
                  modelProvider: "catalyst",
                  cwd: "D:/workspace",
                  turns: [],
                },
              },
            },
            draftThread,
            { conversation: {
              newThread: () => setDraftThread(true),
              selectThread: () => setDraftThread(false),
            } },
          )}
          draftThread={draftThread}
        />
      );
    }

    render(<Harness />);
    expect(conversationRegionThreads).toContain("thread-1");
    conversationRegionThreads.length = 0;

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));

    expect(conversationRegionThreads).toContain(null);
    expect(conversationRegionThreads).not.toContain("thread-1");

    const draftRegion = screen.getByTestId("conversation-region");
    conversationRegionThreads.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "First conversation" }));
    expect(conversationRegionThreads).toContain("thread-1");
    expect(screen.getByTestId("conversation-region")).not.toBe(draftRegion);
  });
});
