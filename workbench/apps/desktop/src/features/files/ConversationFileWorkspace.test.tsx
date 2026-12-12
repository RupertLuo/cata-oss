import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  FileEntryResource,
  FilePageResource,
  FileRootDescriptor,
} from "../../local-backend/contracts";
import type { WorkspaceBinding } from "../workspace/binding";
import { useWorkspaceExplorer } from "./useWorkspaceExplorer";
import {
  ConversationFileWorkspace,
} from "./ConversationFileWorkspace";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const roots: FileRootDescriptor[] = [
  {
    key: "thread:t",
    kind: "taskWorkspace",
    label: "任务文件",
    target: { type: "threadWorkspace", threadId: "t" },
    displayPath: "C:/tasks/t",
  },
  {
    key: "project:p",
    kind: "project",
    label: "项目文件 · Alpha",
    target: { type: "project", projectId: "p" },
    displayPath: "D:/Alpha",
  },
];
const report: FileEntryResource = {
  rootKey: roots[0].key,
  relativePath: "report.md",
  name: "report.md",
  kind: "file",
  size: 12,
  modifiedAt: null,
};
const page: FilePageResource = {
  rootKey: roots[0].key,
  directory: "",
  entries: [report],
  newEntries: [report.relativePath],
  nextOffset: null,
  revision: "1",
};

describe("ConversationFileWorkspace", () => {
  it("restores expanded folders, selection and scroll after closing and reopening the panel", async () => {
    vi.useFakeTimers();
    const folder = { ...report, name: "docs", relativePath: "docs", kind: "directory" as const };
    const child = { ...report, relativePath: "docs/report.md" };
    const workspace = workspaceBinding({ [roots[0].key]: {
      "": { ...page, entries: [folder] }, docs: { ...page, directory: "docs", entries: [child] },
    } });
    function Harness() {
      const explorer = useWorkspaceExplorer({ conversationId: "t", roots });
      return <><button onClick={explorer.openPanel}>重新打开</button>{explorer.open &&
        <ConversationFileWorkspace active conversationId="t" explorerController={explorer}
          roots={roots} workspace={workspace} onOpenPreview={vi.fn()} onFileDeleted={vi.fn()} onFileRenamed={vi.fn()} />}</>;
    }
    const { container } = render(<Harness />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByText("docs"));
    fireEvent.click(screen.getByText("report"));
    const body = container.querySelector(".workspace-explorer-body")!;
    body.scrollTop = 150;
    fireEvent.scroll(body);
    fireEvent.click(screen.getByRole("button", { name: "关闭文件树" }));
    fireEvent.click(screen.getByRole("button", { name: "重新打开" }));
    expect(screen.getByRole("treeitem", { name: /^docs/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("treeitem", { name: /report.md/ })).toHaveAttribute("aria-selected", "true");
    expect(container.querySelector(".workspace-explorer-body")?.scrollTop).toBe(150);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  });

  it("uses native window activity and coalesces return notifications", async () => {
    vi.useFakeTimers();
    let activity!: Parameters<Window["catalystDesktop"]["onWindowActivityChanged"]>[0];
    const unsubscribe = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      getWindowActivity: async () => ({ visible: false, focused: false }),
      onWindowActivityChanged: (listener: typeof activity) => { activity = listener; return unsubscribe; },
    });
    const workspace = workspaceBinding({ [roots[0].key]: { "": page } });
    const refresh = vi.fn(async () => page);
    workspace.actions.refreshFiles = refresh;
    const view = render(<ConversationFileWorkspace active conversationId="t" roots={[roots[0]]}
      workspace={workspace} onOpenPreview={vi.fn()} onFileDeleted={vi.fn()} onFileRenamed={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).not.toHaveBeenCalled();
    act(() => {
      activity({ visible: true, focused: false });
      activity({ visible: true, focused: true });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(1);
    fireEvent.focus(window);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => activity({ visible: true, focused: false }));
    act(() => activity({ visible: true, focused: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
  it.each(roots)("refreshes $kind on activation and root events without polling or streaming refreshes", async (root) => {
    vi.useFakeTimers();
    const workspace = workspaceBinding({ [root.key]: { "": page } });
    const refresh = vi.fn(async () => page);
    workspace.actions.refreshFiles = refresh;
    const props = { active: true, conversationId: "t", onFileDeleted: vi.fn(), onFileRenamed: vi.fn(),
      onOpenPreview: vi.fn(), roots: [root], workspace };
    const view = render(<ConversationFileWorkspace {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(1);
    for (let n = 0; n < 20; n++) view.rerender(<ConversationFileWorkspace {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(workspace.actions.refreshFileInvalidations).not.toHaveBeenCalled();
    view.rerender(<ConversationFileWorkspace {...props} active={false} />);
    workspace.state.fileRefreshVersionsByRoot = { [root.key]: 1 };
    view.rerender(<ConversationFileWorkspace {...props} active={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender(<ConversationFileWorkspace {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
  it("keeps the explorer mounted when opening a preview from a dual-root tree", () => {
    const onOpenPreview = vi.fn();
    const props = {
      active: true,
      conversationId: "t",
      onFileDeleted: vi.fn(),
      onFileRenamed: vi.fn(),
      onOpenPreview,
      roots,
      workspace: workspaceBinding({ [roots[0].key]: { "": page } }),
    };
    const { rerender } = render(<ConversationFileWorkspace {...props} />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "任务文件",
      "项目文件 · Alpha",
    ]);
    fireEvent.click(screen.getByRole("treeitem", { name: /report\.md/ }));
    expect(onOpenPreview).toHaveBeenCalledWith(expect.objectContaining({
      rootKey: roots[0].key,
      relativePath: "report.md",
      path: "C:/tasks/t/report.md",
    }));
    rerender(<ConversationFileWorkspace {...props} />);
    expect(screen.getByRole("treeitem", { name: /report\.md/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });


});

function workspaceBinding(
  pages: Record<string, Record<string, FilePageResource>>,
  refreshFileInvalidations = vi.fn(),
): WorkspaceBinding {
  return {
    state: {
      fileRefreshVersionsByRoot: {},
      fileInvalidationsByRoot: {},
      filePagesByRoot: pages,
    },
    actions: {
      loadFiles: vi.fn(),
      refreshFileInvalidations,
      searchFiles: vi.fn(async (_target, query) => ({ query, matches: [] })),
    },
  } as unknown as WorkspaceBinding;
}
