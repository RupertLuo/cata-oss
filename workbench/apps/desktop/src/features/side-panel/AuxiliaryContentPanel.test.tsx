// Boundary: auxiliary content contains preview and browser only.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuxiliaryContentPanel } from "./AuxiliaryContentPanel";
import type { AuxiliaryPanelMode } from "./useAuxiliaryPanel";
vi.mock("../preview/DocumentPreview", () => ({
  DocumentPreview: ({ active }: { active: boolean }) => <div data-testid="office-preview" data-active={active} />,
}));

vi.mock("./browser/BrowserHostSurface", () => ({
  BrowserViewport: () => {
    useLayoutEffect(() => { if (resizeFault.enabled) vi.stubGlobal("ResizeObserver", {}); }, []);
    return <div data-testid="browser-viewport" />;
  },
}));

const resizeFault = { enabled: false };

let resizeObserverConstructor: typeof ResizeObserver;

function RestoreResizeObserverAfterAuxiliaryEffect({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    vi.stubGlobal("ResizeObserver", resizeObserverConstructor);
  }, []);
  return children;
}

const previewController = {
  activate: vi.fn(), activeKey: null, activeTab: null, tabs: [], close: vi.fn(), closeAll: vi.fn(),
  closeOthers: vi.fn(), open: vi.fn(), removeWorkspaceFile: vi.fn(), renameWorkspaceFile: vi.fn(), setScrollTop: vi.fn(),
};
const previewProps = { previewController, onOpenWithDefault: vi.fn() };

let layoutWidth = 1_760;
let resizeCallbacks: ResizeObserverCallback[] = [];
let disconnectResizeObserver = vi.fn();

beforeEach(() => {
  resizeFault.enabled = false;
  layoutWidth = 1_760;
  resizeCallbacks = [];
  disconnectResizeObserver = vi.fn();
  vi.stubGlobal("innerWidth", 2_000);
  class ResizeObserverStub implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(callback);
    }
    disconnect() {
      disconnectResizeObserver();
    }
    observe() {}
    unobserve() {}
  }
  resizeObserverConstructor = ResizeObserverStub;
  vi.stubGlobal("ResizeObserver", resizeObserverConstructor);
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

describe("AuxiliaryContentPanel", () => {
  it("selects and closes actual browser pages beside files through the task-owned controller", async () => {
    let page = "one";
    let pages = ["one", "two"];
    const status = () => ({ ok: true, ready: true, page,
      sessions: pages.map((id) => ({ page: id, title: `Page ${id}`, url: `https://${id}.example`, active: id === page })) });
    const tabs = vi.fn(async ({ op, page: requested }: { op: string; page?: string }) => {
      if (op === "select") page = requested!;
      if (op === "close") { pages = pages.filter((id) => id !== requested); page = pages[0] ?? ""; }
      return status();
    });
    vi.stubGlobal("catalystDesktop", { browserHost: { status: vi.fn(async () => status()), tabs,
      onActivity: vi.fn(() => () => {}), hide: vi.fn(async () => status()) } });
    const file = { key: "file", scrollTop: 0, target: { name: "model.xlsx", path: "/model.xlsx" } };
    function Harness() {
      const [mode, setMode] = useState<AuxiliaryPanelMode>("preview");
      return <AuxiliaryContentPanel conversationId="thread-a" mode={mode} onModeChange={setMode}
        onClose={vi.fn()} onOpenWithDefault={vi.fn()}
        previewController={{ ...previewController, tabs: [file], activeTab: file, activeKey: file.key }} />;
    }
    render(<Harness />);
    await act(async () => {});
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: "Page two" })));
    expect(tabs).toHaveBeenLastCalledWith({ session: "catalyst-agent-browser:thread-a", op: "select", page: "two", url: undefined });
    expect(screen.getByRole("tab", { name: "Page two" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("office-preview")).toHaveAttribute("data-active", "false");
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: "model.xlsx" })));
    expect(screen.getByTestId("office-preview")).toHaveAttribute("data-active", "true");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "关闭 Page two" })));
    expect(screen.queryByRole("tab", { name: "Page two" })).toBeNull();
    expect(screen.getByRole("tab", { name: "model.xlsx" })).toHaveAttribute("aria-selected", "true");
  });

  it("maximizes preview and browser without losing docked width, and Escape restores", () => {
    localStorage.setItem("catalyst.auxiliary-panel.width.v1", "720");
    const p = { conversationId: null, onClose: vi.fn(), onModeChange: vi.fn(), ...previewProps };
    const view = render(<AuxiliaryContentPanel {...p} mode="preview" />);
    const panel = screen.getByRole("complementary", { name: "辅助面板" });
    fireEvent.click(screen.getByRole("button", { name: "最大化面板" }));
    expect(panel).toHaveClass("is-maximized");
    expect(screen.getByRole("separator")).toHaveAttribute("aria-disabled", "true");
    view.rerender(<AuxiliaryContentPanel {...p} mode="browser" />);
    expect(panel).toHaveClass("is-maximized");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(panel).not.toHaveClass("is-maximized");
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "720");
    expect(localStorage.getItem("catalyst.auxiliary-panel.width.v1")).toBe("720");
    expect(p.onClose).not.toHaveBeenCalled();
  });

  it("uses the synchronous parent measurement when ResizeObserver is unavailable", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    localStorage.setItem("catalyst.auxiliary-panel.width.v1", "1200");

    render(
      <AuxiliaryContentPanel
        conversationId={null}
        mode="preview"
        onClose={vi.fn()}
        onModeChange={vi.fn()}
        {...previewProps}
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整辅助面板宽度" });
    expect(separator).toHaveAttribute("aria-valuemax", "1400");
    expect(separator).toHaveAttribute("aria-valuenow", "1200");
    expect(screen.getByRole("complementary", { name: "辅助面板" })).toHaveStyle({
      "--catalyst-docked-panel-width": "1200px",
    });
  });

  it("uses the synchronous parent measurement when ResizeObserver is a plain object", () => {
    localStorage.setItem("catalyst.auxiliary-panel.width.v1", "1200");
    resizeFault.enabled = true;

    render(
      <RestoreResizeObserverAfterAuxiliaryEffect>
        <AuxiliaryContentPanel
          conversationId={null}
          mode="preview"
          onClose={vi.fn()}
          onModeChange={vi.fn()}
          {...previewProps}
        />
      </RestoreResizeObserverAfterAuxiliaryEffect>,
    );

    const separator = screen.getByRole("separator", { name: "调整辅助面板宽度" });
    expect(separator).toHaveAttribute("aria-valuemax", "1400");
    expect(separator).toHaveAttribute("aria-valuenow", "1200");
  });

  it("re-clamps and persists an oversized auxiliary width when the live region shrinks", () => {
    localStorage.setItem("catalyst.auxiliary-panel.width.v1", "1200");
    const { unmount } = render(
      <AuxiliaryContentPanel
        conversationId={null}
        mode="preview"
        onClose={vi.fn()}
        onModeChange={vi.fn()}
        {...previewProps}
      />,
    );

    const separator = screen.getByRole("separator", { name: "调整辅助面板宽度" });
    const panel = screen.getByRole("complementary", { name: "辅助面板" });
    expect(separator).toHaveAttribute("aria-valuemax", "1400");
    expect(separator).toHaveAttribute("aria-valuenow", "1200");

    layoutWidth = 1_000;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    expect(separator).toHaveAttribute("aria-valuemax", "640");
    expect(separator).toHaveAttribute("aria-valuenow", "640");
    expect(panel).toHaveStyle({ "--catalyst-docked-panel-width": "640px" });
    expect(localStorage.getItem("catalyst.auxiliary-panel.width.v1")).toBe("640");

    unmount();
    expect(disconnectResizeObserver).toHaveBeenCalledTimes(resizeCallbacks.length);
  });

  it("shows one workspace tab bar with file and browser actions in the add menu", () => {
    render(
      <AuxiliaryContentPanel
        conversationId={null}
        mode="preview"
        onClose={vi.fn()}
        onModeChange={vi.fn()}
        {...previewProps}
      />,
    );
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "打开文件" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "预览" })).toBeNull();
    expect(screen.getByRole("button", { name: "新建工作区标签" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "侧边聊天" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "文件" })).not.toBeInTheDocument();
    expect(screen.getByText("从工作区目录中选择文件")).toBeVisible();
  });

  it("mounts the browser viewport in browser mode without a nested tab bar", () => {
    render(
      <AuxiliaryContentPanel
        conversationId="thread-a"
        mode="browser"
        onClose={vi.fn()}
        onModeChange={vi.fn()}
        {...previewProps}
      />,
    );

    expect(screen.getByTestId("browser-viewport")).toBeVisible();
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
  });
});
