// Core regression: render isolation across independent conversation regions.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/MainConversationPane.render-boundary.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import {
  MainConversationPane,
  type MainConversationPaneProps,
} from "./MainConversationPane";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import {
  initialWorkbenchState,
  type WorkbenchState,
} from "../../state/workbench-store";
import { shellBindings, readyModelState } from "./WorkbenchShell.test-fixtures";

const { conversationWorkspaceProps, conversationWorkspaceRender } = vi.hoisted(
  () => ({
    conversationWorkspaceProps: vi.fn(),
    conversationWorkspaceRender: vi.fn(),
  }),
);

vi.mock("../conversation/ConversationWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../conversation/ConversationWorkspace")
    >();
  return {
    ...actual,
    ConversationWorkspace: (props: unknown) => {
      conversationWorkspaceProps(props);
      conversationWorkspaceRender();
      return <div data-testid="conversation-workspace" />;
    },
  };
});

beforeEach(() => {
  conversationWorkspaceProps.mockClear();
  conversationWorkspaceRender.mockClear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MainConversationPane render boundary", () => {
  it("switches file roots without committing the conversation workspace", () => {
    render(<MainConversationPane {...panePropsWithTwoCommittedRoots()} />);
    expect(conversationWorkspaceRender).toHaveBeenCalled();
    // Initial source-picker setup may commit; switching a root must add no commits.
    conversationWorkspaceRender.mockClear();

    fireEvent.click(screen.getByRole("tab", { name: /附加文件夹/ }));

    expect(screen.getByRole("tree", { name: /附加文件夹/ })).toBeVisible();
    expect(conversationWorkspaceRender).not.toHaveBeenCalled();
  });

  it("keeps draft placement out of an existing conversation", () => {
    const props = panePropsWithTwoCommittedRoots();
    props.workspace.state = {
      ...props.workspace.state,
      draftPlacement: { type: "projectRoot", projectId: "project-2" },
    };

    render(<MainConversationPane {...props} />);

    expect(conversationWorkspaceProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        placementValue: { type: "projectRoot", projectId: "project-1" },
      }),
    );
  });

  it("closes conversation panels when a new task replaces the active thread", async () => {
    const props = panePropsWithTwoCommittedRoots();
    const view = render(<MainConversationPane {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "切换辅助面板" }));
    expect(
      screen.getByRole("complementary", { name: "辅助面板" }),
    ).toBeVisible();
    expect(screen.getByRole("complementary", { name: "文件树" })).toBeVisible();

    view.rerender(
      <MainConversationPane {...props} draftThread workspaceRevision={1} />,
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("complementary", { name: "辅助面板" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("complementary", { name: "文件树" }),
      ).not.toBeInTheDocument();
    });
  });
});

function panePropsWithTwoCommittedRoots(): MainConversationPaneProps {
  const thread: ThreadResource = {
    id: "thread-1",
    name: "Imported task",
    preview: "hello",
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "C:/old-workspace",
    turns: [],
  };
  const state: WorkbenchState = {
    ...initialWorkbenchState(),
    ...readyModelState,
    activeThreadId: thread.id,
    rootState: "ready",
    threadOrder: [thread.id],
    threads: { [thread.id]: thread },
    placements: {
      [thread.id]: {
        threadId: thread.id,
        target: { type: "projectRoot", projectId: "project-1" },
        revision: 1,
        updatedAt: 1,
      },
    },
    projectOrder: ["project-1"],
    projects: {
      "project-1": {
        id: "project-1",
        name: "Alpha",
        root: "D:/Alpha",
        createdAt: 1,
        updatedAt: 1,
      },
    },
  };
  const bindings = shellBindings(state);
  return {
    conversation: bindings.conversation,
    workspace: bindings.workspace,
    shell: bindings.shell,
    settings: bindings.settings,
    pptProModels: [],
    pptProModel: bindings.pptPro.state.model,
    onResolveTransferStationItem: bindings.transferStation.actions.resolve,
    active: true,
    draftThread: false,
    installFrozen: false,
    onActivityChange: vi.fn(),
    onOpenMeeting: vi.fn(),
    onOpenPptPro: vi.fn(),
    onOpenProviderSettings: vi.fn(),
    onOptimisticSubmissionClear: vi.fn(),
    openArtifactPath: vi.fn(),
    optimisticSubmission: null,
    workspaceRevision: 0,
  };
}
