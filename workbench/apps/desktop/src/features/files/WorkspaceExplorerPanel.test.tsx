import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileRootDescriptor } from "../../local-backend/contracts";
import { WorkspaceExplorerPanel } from "./WorkspaceExplorerPanel";

let layoutWidth = 1_760;
let resizeCallbacks: ResizeObserverCallback[] = [];
let disconnectResizeObserver = vi.fn();

beforeEach(() => {
  layoutWidth = 1_760;
  resizeCallbacks = [];
  disconnectResizeObserver = vi.fn();
  vi.stubGlobal("innerWidth", 2_016);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(callback);
    }
    disconnect() {
      disconnectResizeObserver();
    }
    observe() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    bottom: 0,
    height: 0,
    left: 0,
    right: layoutWidth,
    toJSON: () => ({}),
    top: 0,
    width: layoutWidth,
    x: 0,
    y: 0,
  }));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const roots: FileRootDescriptor[] = [
  {
    key: "thread:t",
    kind: "taskWorkspace",
    label: "主工作区 · Temporary task",
    target: { type: "threadWorkspace", threadId: "t" },
    displayPath: "C:/tasks/t",
  },
  {
    key: "project:p",
    kind: "project",
    label: "附加文件夹 · Alpha",
    target: { type: "project", projectId: "p" },
    displayPath: "D:/Alpha",
  },
];

describe("WorkspaceExplorerPanel", () => {
  it("uses the synchronous parent measurement when ResizeObserver is unavailable", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    localStorage.setItem("catalyst.workspace-explorer.width.v1", "700");

    render(
      <WorkspaceExplorerPanel
        activeRootKey={null}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={[]}
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整文件树宽度" });
    expect(separator).toHaveAttribute("aria-valuemax", "840");
    expect(separator).toHaveAttribute("aria-valuenow", "700");
    expect(screen.getByRole("complementary", { name: "文件树" })).toHaveStyle({
      "--catalyst-docked-panel-width": "700px",
    });
  });

  it("uses the synchronous parent measurement when ResizeObserver is null", () => {
    vi.stubGlobal("ResizeObserver", null);
    localStorage.setItem("catalyst.workspace-explorer.width.v1", "700");

    render(
      <WorkspaceExplorerPanel
        activeRootKey={null}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={[]}
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整文件树宽度" });
    expect(separator).toHaveAttribute("aria-valuemax", "840");
    expect(separator).toHaveAttribute("aria-valuenow", "700");
  });

  it("re-clamps and persists an oversized explorer width when the live workspace shrinks", () => {
    localStorage.setItem("catalyst.workspace-explorer.width.v1", "900");
    const { unmount } = render(
      <WorkspaceExplorerPanel
        activeRootKey={null}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={[]}
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整文件树宽度" });
    const panel = screen.getByRole("complementary", { name: "文件树" });
    expect(separator).toHaveAttribute("aria-valuemax", "840");
    expect(separator).toHaveAttribute("aria-valuenow", "840");

    layoutWidth = 1_000;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    expect(separator).toHaveAttribute("aria-valuemax", "384");
    expect(separator).toHaveAttribute("aria-valuenow", "384");
    expect(panel).toHaveStyle({ "--catalyst-docked-panel-width": "384px" });
    expect(localStorage.getItem("catalyst.workspace-explorer.width.v1")).toBe("384");

    unmount();
    expect(disconnectResizeObserver).toHaveBeenCalledOnce();
  });

  it("renders root tabs in descriptor order and only the active tree", () => {
    render(
      <WorkspaceExplorerPanel
        activeRootKey={roots[0].key}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={roots}
      />,
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "主工作区 · Temporary task",
      "附加文件夹 · Alpha",
    ]);
    expect(screen.getByRole("complementary", { name: "文件树" })).toBeVisible();
    expect(screen.getByRole("tree", { name: "主工作区 · Temporary task" })).toBeVisible();
    expect(screen.queryByRole("tree", { name: "附加文件夹 · Alpha" })).not.toBeInTheDocument();
  });

  it("omits the root switcher when there is only one file root", () => {
    render(
      <WorkspaceExplorerPanel
        activeRootKey={roots[0].key}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={[roots[0]]}
      />,
    );

    expect(screen.queryByRole("tablist", { name: "文件根目录" })).not.toBeInTheDocument();
    expect(screen.getByRole("tree", { name: roots[0].label })).toBeVisible();
  });

  it("explains that a temporary draft workspace is created on send", () => {
    render(
      <WorkspaceExplorerPanel
        activeRootKey={null}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={[]}
        temporaryDraft
      />,
    );
    expect(screen.getByText("发送消息后创建任务文件夹")).toBeVisible();
  });

  it("owns search in the top explorer header without duplicate tree chrome", () => {
    const onOpenSearch = vi.fn();
    const { container } = render(
      <WorkspaceExplorerPanel
        activeRootKey={roots[0].key}
        invalidations={{}}
        onClose={vi.fn()}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenSearch={onOpenSearch}
        onSelectRoot={vi.fn()}
        pagesByRoot={{}}
        roots={roots}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "搜索文件" }));
    expect(onOpenSearch).toHaveBeenCalledOnce();
    expect(container.querySelector(".file-explorer-header")).not.toBeInTheDocument();
  });
});
