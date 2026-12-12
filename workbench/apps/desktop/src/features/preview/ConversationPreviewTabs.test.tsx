// Boundary: accessible multi-file preview tab strip and active viewer composition.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const documentPreviewCloseResults = vi.hoisted(
  () => new Map<string, boolean>(),
);
const documentPreviewCloseCalls = vi.hoisted(() => new Map<string, number>());
const documentPreviewCloseManyCalls = vi.hoisted(
  () => [] as { owner: string; leaseIds: string[] }[],
);

vi.mock("./DocumentPreview", () => ({
  DocumentPreview: ({
    active,
    initialScrollTop,
    onCloseRequestChange,
    target,
  }: {
    active?: boolean;
    initialScrollTop?: number;
    onCloseRequestChange?(
      request:
        | { closeMany(leaseIds: readonly string[]): Promise<boolean>; leaseId: string }
        | null,
    ): void;
    target: { name: string };
  }) => {
    onCloseRequestChange?.({
      leaseId: `lease:${target.name}`,
      closeMany: async (leaseIds) => {
        documentPreviewCloseManyCalls.push({
          owner: target.name,
          leaseIds: [...leaseIds],
        });
        for (const leaseId of leaseIds) {
          const name = leaseId.replace(/^lease:/u, "");
          documentPreviewCloseCalls.set(
            name,
            (documentPreviewCloseCalls.get(name) ?? 0) + 1,
          );
          if (documentPreviewCloseResults.get(name) === false) return false;
        }
        return true;
      },
    });
    return (
      <div
        aria-label={`${target.name} 预览`}
        data-active={active ? "true" : "false"}
        data-scroll-top={initialScrollTop}
      />
    );
  },
}));

import type { ConversationPreviewTabsController } from "./useConversationPreviewTabs";
import { ConversationPreviewTabs } from "./ConversationPreviewTabs";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  documentPreviewCloseCalls.clear();
  documentPreviewCloseManyCalls.length = 0;
  documentPreviewCloseResults.clear();
});

describe("ConversationPreviewTabs", () => {
  it("shares one tab list with browser pages and retains inactive Office viewers", () => {
    const controller = controllerWith("model.xlsx");
    const select = vi.fn(), close = vi.fn(), activateFile = vi.fn();
    render(<ConversationPreviewTabs controller={controller} onOpenWithDefault={vi.fn()}
      onActivateFile={activateFile} activeAdditionalKey="browser:one"
      additionalTabs={[{ key: "browser:one", title: "Research", icon: null, onActivate: select, onClose: close }]}
      additionalPanel={<div>Browser viewport</div>} />);
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Research" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("model.xlsx 预览")).toHaveAttribute("data-active", "false");
    fireEvent.click(screen.getByRole("tab", { name: "model.xlsx" }));
    expect(controller.activate).toHaveBeenCalledWith(controller.activeKey);
    expect(activateFile).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "关闭 Research" }));
    expect(close).toHaveBeenCalledOnce();
    expect(controller.close).not.toHaveBeenCalled();
  });
  it("reveals the active tab and scrolls overflowing tabs with wheel, buttons and dragging", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(660);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(220);
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("conversation-preview-tab-item")
        ? Array.from(this.parentElement!.children).indexOf(this) * 220 : 0;
    });
    const controller = controllerWith("a.md", "b.md", "c.md");
    render(<ConversationPreviewTabs controller={controller} onOpenWithDefault={vi.fn()} />);
    const list = screen.getByRole("tablist", { name: "工作区标签页" });
    expect(list.scrollLeft).toBe(460);
    expect(screen.getByRole("button", { name: "向右滚动文件标签" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "向左滚动文件标签" }));
    expect(list.scrollLeft).toBe(300);
    fireEvent.wheel(list, { deltaY: -120 });
    expect(list.scrollLeft).toBe(180);
    fireEvent.wheel(list, { deltaX: 40 });
    expect(list.scrollLeft).toBe(220);
    fireEvent.wheel(list, { deltaY: 50, ctrlKey: true });
    expect(list.scrollLeft).toBe(220);

    const tab = screen.getByRole("tab", { name: "a.md" });
    fireEvent.pointerDown(tab, { button: 0, pointerType: "mouse", pointerId: 1, clientX: 120 });
    fireEvent.pointerMove(list, { pointerId: 1, clientX: 60 });
    expect(list.scrollLeft).toBe(280);
    fireEvent.pointerUp(list, { pointerId: 1 });
    fireEvent.click(tab, { detail: 1 });
    expect(controller.activate).not.toHaveBeenCalled();
    expect(controller.close).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "向右滚动文件标签" }));
    expect(list.scrollLeft).toBe(440);
    fireEvent.click(screen.getByRole("button", { name: "关闭 c.md" }));
    await vi.waitFor(() => expect(controller.close).toHaveBeenCalledWith("thread:x\0c.md"));
  });

  it("opens the active file in its default application", () => {
    const controller = controllerWith("a.md", "b.md");
    const open = vi.fn();
    render(<ConversationPreviewTabs controller={controller} onOpenFilePath={vi.fn()} onOpenWithDefault={open} />);
    fireEvent.click(screen.getByRole("button", { name: "用默认应用打开文件" }));
    expect(open).toHaveBeenCalledWith(controller.activeTab!.target);
  });

  it("switches tabs and exposes close current, others, and all", async () => {
    const controller = controllerWith("a.md", "b.md");
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("tab", { name: "a.md" }).querySelector(".file-type-icon"),
    ).toHaveAttribute("data-file-icon", "markdown");

    fireEvent.click(screen.getByRole("tab", { name: "a.md" }));
    expect(controller.activate).toHaveBeenCalledWith("thread:x\0a.md");
    fireEvent.contextMenu(screen.getByRole("tab", { name: "a.md" }), {
      clientX: 40,
      clientY: 30,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他" }));
    await vi.waitFor(() =>
      expect(controller.closeOthers).toHaveBeenCalledWith("thread:x\0a.md"),
    );

    fireEvent.click(screen.getByRole("button", { name: "关闭 b.md" }));
    await vi.waitFor(() =>
      expect(controller.close).toHaveBeenCalledWith("thread:x\0b.md"),
    );
  });

  it("keeps inactive viewers mounted with their remembered scroll", () => {
    const controller = controllerWith("a.md", "b.md");
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("b.md 预览")).toHaveAttribute(
      "data-scroll-top",
      "240",
    );
    expect(screen.getByLabelText("a.md 预览")).toHaveAttribute(
      "data-active",
      "false",
    );
    expect(screen.getByLabelText("b.md 预览")).toHaveAttribute(
      "data-active",
      "true",
    );
  });

  it("leaves a tab open when its editor close guard cancels", async () => {
    documentPreviewCloseResults.set("b.md", false);
    const controller = controllerWith("a.md", "b.md");
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "关闭 b.md" }));

    await vi.waitFor(() =>
      expect(documentPreviewCloseCalls.get("b.md")).toBe(1),
    );
    expect(controller.close).not.toHaveBeenCalled();
  });

  it("keeps every tab when one atomic close-all request is cancelled", async () => {
    documentPreviewCloseResults.set("a.md", false);
    const controller = controllerWith("a.md", "b.md");
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("tab", { name: "a.md" }), {
      clientX: 40,
      clientY: 30,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭全部" }));

    await vi.waitFor(() =>
      expect(documentPreviewCloseManyCalls).toEqual([
        {
          owner: "a.md",
          leaseIds: ["lease:a.md", "lease:b.md"],
        },
      ]),
    );
    expect(controller.closeAll).not.toHaveBeenCalled();
    expect(screen.getByLabelText("a.md 预览")).toBeInTheDocument();
    expect(screen.getByLabelText("b.md 预览")).toBeInTheDocument();
  });

  it("removes tabs only after the atomic close-all request is accepted", async () => {
    const controller = controllerWith("a.md", "b.md");
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("tab", { name: "a.md" }), {
      clientX: 40,
      clientY: 30,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭全部" }));

    await vi.waitFor(() =>
      expect(controller.closeAll).toHaveBeenCalledTimes(1),
    );
    expect(documentPreviewCloseManyCalls).toEqual([
      {
        owner: "a.md",
        leaseIds: ["lease:a.md", "lease:b.md"],
      },
    ]);
  });

  it("renders an empty state without an invalid tab selection", () => {
    const controller = controllerWith();
    render(
      <ConversationPreviewTabs
        controller={controller}
        onOpenFilePath={vi.fn()}
        onOpenWithDefault={vi.fn()}
      />,
    );
    expect(screen.getByText("从工作区目录中选择文件")).toBeVisible();
    expect(screen.getByRole("tab", { name: "打开文件" })).toBeVisible();
  });
});

function controllerWith(...names: string[]): ConversationPreviewTabsController {
  const tabs = names.map((name, index) => ({
    key: `thread:x\0${name}`,
    scrollTop: index === 1 ? 240 : 0,
    target: {
      path: `C:/managed/x/${name}`,
      name,
      rootKey: "thread:x",
      relativePath: name,
    },
  }));
  const activeTab = tabs.at(-1) ?? null;
  return {
    activate: vi.fn(),
    activeKey: activeTab?.key ?? null,
    activeTab,
    close: vi.fn(),
    closeAll: vi.fn(),
    closeOthers: vi.fn(),
    open: vi.fn(),
    removeWorkspaceFile: vi.fn(),
    renameWorkspaceFile: vi.fn(),
    setScrollTop: vi.fn(),
    tabs,
  };
}
