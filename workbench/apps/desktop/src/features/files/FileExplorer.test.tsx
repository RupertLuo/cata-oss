// Boundary: Renderer tests for file-explorer interactions and desktop delegation.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  FileEntryResource,
  FileInvalidationResource,
  FilePageResource,
  FileRootDescriptor,
  ProjectResource,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { WorkspaceFileActions } from "../../platform/workspace-files";
import { FileExplorer } from "./FileExplorer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const project: ProjectResource = {
  id: "project-1",
  name: "Catalyst",
  root: "D:/private/catalyst",
  createdAt: 1,
  updatedAt: 2,
};

const projectRoot: FileRootDescriptor = {
  key: `project:${project.id}`,
  kind: "project",
  label: `项目文件 · ${project.name}`,
  target: { type: "project", projectId: project.id },
  displayPath: project.root,
};

const taskRoot: FileRootDescriptor = {
  key: "thread:thread-1",
  kind: "taskWorkspace",
  label: "任务文件",
  target: { type: "threadWorkspace", threadId: "thread-1" },
  displayPath: "C:/managed/thread-1/w",
};

function entry(
  relativePath: string,
  kind: FileEntryResource["kind"],
  size = 0,
): FileEntryResource {
  return {
    rootKey: `project:${project.id}`,
    relativePath,
    name: relativePath.split("/").at(-1) ?? relativePath,
    kind,
    size,
    modifiedAt: 1_704_067_200_000,
  };
}

function page(
  directory: string,
  entries: FileEntryResource[],
  nextOffset: number | null = null,
): FilePageResource {
  return {
    rootKey: `project:${project.id}`,
    directory,
    entries,
    newEntries: entries.map((item) => item.relativePath),
    nextOffset,
    revision: `${directory || "root"}-1`,
  };
}

describe("FileExplorer", () => {
  it.each([false, true])("restores scroll after recovered pages arrive unless the user scrolls (user intent: %s)", async (userScrolls) => {
    let maximumScroll = 0;
    let position = 0;
    // jsdom has no layout. Model the browser's clamping when the tree is empty.
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(() => position);
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation((value) => {
      position = Math.min(maximumScroll, Math.max(0, value));
    });
    const viewState = { scrollTop: 600 };
    const load = vi.fn(async () => undefined);
    const tree = (pages: Record<string, FilePageResource>) => (
      <div className="workspace-explorer-body" data-testid="scroll-container">
        <FileExplorer onLoadPage={load} root={projectRoot} pages={pages} viewState={viewState} />
      </div>
    );
    const view = render(tree({}));
    const scroll = screen.getByTestId("scroll-container");
    fireEvent.scroll(scroll);
    expect(position).toBe(0);
    expect(viewState.scrollTop).toBe(600);
    if (userScrolls) {
      fireEvent.wheel(scroll);
      maximumScroll = 100;
      scroll.scrollTop = 50;
      fireEvent.scroll(scroll);
    }
    maximumScroll = 1_000;
    view.rerender(tree({ "": page("", Array.from({ length: 40 }, (_, index) => entry(`${index}.txt`, "file"))) }));
    await act(async () => {});
    expect(position).toBe(userScrolls ? 50 : 600);
    fireEvent.scroll(scroll);
    expect(viewState.scrollTop).toBe(userScrolls ? 50 : 600);
  });

  it("refreshes the saved Office file's directory without reopening its preview", async () => {
    let saved!: Parameters<Window["catalystDesktop"]["onCataOfficeFileSaved"]>[0];
    const unsubscribe = vi.fn();
    vi.stubGlobal("catalystDesktop", { onCataOfficeFileSaved: (listener: typeof saved) => { saved = listener; return unsubscribe; } });
    const load = vi.fn(async () => undefined);
    const open = vi.fn();
    const view = render(<FileExplorer onLoadPage={load} onOpenFile={open} root={projectRoot} refreshContext="account-a"
      pages={{ "": page("", [entry("report.docx", "file")]) }} />);
    act(() => saved({ filePath: "D:/other/report.docx", fileId: "other", revision: 1, refreshContexts: ["account-a"] }));
    expect(load).not.toHaveBeenCalled();
    act(() => saved({ filePath: "D:/private/catalyst/report.docx", fileId: "old", revision: 1, refreshContexts: ["old-account"] }));
    expect(load).not.toHaveBeenCalled();
    act(() => saved({ filePath: "D:/private/catalyst/report.docx", fileId: "report", revision: 1, refreshContexts: ["account-a"] }));
    await waitFor(() => expect(load).toHaveBeenCalledWith(projectRoot.target, "", 0, 200));
    expect(open).not.toHaveBeenCalled();
    const previousUnsubscribes = unsubscribe.mock.calls.length;
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(previousUnsubscribes + 1);
  });
  it.each([
    ["D:/private/catalyst", "\\\\?\\D:\\private\\catalyst\\Docs\\report.docx"],
    ["//server/share", "\\\\?\\UNC\\server\\share\\Docs\\report.docx"],
  ])("matches Office save paths against visible directories in %s", async (displayPath, filePath) => {
    let saved!: Parameters<Window["catalystDesktop"]["onCataOfficeFileSaved"]>[0];
    vi.stubGlobal("catalystDesktop", { onCataOfficeFileSaved: (listener: typeof saved) => { saved = listener; return () => {}; } });
    const load = vi.fn(async () => undefined);
    render(<FileExplorer onLoadPage={load} root={{ ...projectRoot, displayPath }} refreshContext="account-a"
      pages={{ "": page("", [entry("Docs", "directory")]), Docs: page("Docs", []) }} />);
    act(() => saved({ filePath, fileId: "report", revision: 1, refreshContexts: ["account-a"] }));
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "展开 Docs" }));
    await act(async () => {});
    load.mockClear();
    act(() => saved({ filePath, fileId: "report", revision: 2, refreshContexts: ["account-a"] }));
    await waitFor(() => expect(load).toHaveBeenCalledWith(projectRoot.target, "Docs", 0, 200));
  });
  it("discards a remembered selection absent from the first recovered directory page", () => {
    const viewState = { selectedNode: "docs/a.md", activeNode: "docs/a.md", expanded: new Set(["", "docs"]) };
    const load = vi.fn(async () => undefined);
    const view = render(<FileExplorer onLoadPage={load} root={projectRoot} pages={{}} viewState={viewState} />);
    view.rerender(<FileExplorer onLoadPage={load} root={projectRoot} pages={{ "": page("", []) }} viewState={viewState} />);
    expect(viewState.selectedNode).toBeNull();
    expect(viewState.expanded.has("docs")).toBe(false);
  });
  it("clears selection and restores parent focus after an external deletion", () => {
    const load = vi.fn(async () => undefined);
    const viewState = {};
    const pages = { "": page("", [entry("docs", "directory")]), docs: page("docs", [entry("docs/a.md", "file")]) };
    const view = render(<FileExplorer onLoadPage={load} root={projectRoot} pages={pages} viewState={viewState} />);
    fireEvent.click(screen.getByRole("button", { name: "展开 docs" }));
    fireEvent.click(screen.getByRole("treeitem", { name: /^a.md / }));
    view.rerender(<FileExplorer onLoadPage={load} root={projectRoot} pages={{ ...pages, docs: page("docs", []) }} viewState={viewState} />);
    expect(screen.getByRole("treeitem", { name: /^docs / })).toHaveFocus();
    expect(viewState).toMatchObject({ selectedNode: null, activeNode: "docs" });
    view.rerender(<FileExplorer onLoadPage={load} root={projectRoot} pages={pages} viewState={viewState} />);
    expect(screen.getByRole("treeitem", { name: /^a.md / })).toHaveAttribute("aria-selected", "false");
    view.rerender(<FileExplorer onLoadPage={load} root={projectRoot} pages={{ "": page("", []) }} viewState={viewState} />);
    view.rerender(<FileExplorer onLoadPage={load} root={projectRoot} pages={pages} viewState={viewState} />);
    expect(screen.getByRole("treeitem", { name: /^docs / })).toHaveAttribute("aria-expanded", "false");
  });
  it("keeps cached rows visible after a refresh fails and retries on the next file activation", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    render(<FileExplorer onLoadPage={load} root={projectRoot}
      pages={{ "": page("", [entry("a.md", "file")]) }} />);
    fireEvent.click(screen.getByRole("treeitem", { name: /^a.md / }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载文件");
    expect(screen.getByRole("treeitem", { name: /^a.md / })).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /^a.md / }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("activates folders by name and keyboard and refreshes cached children on expansion", async () => {
    const load = vi.fn(async () => undefined);
    const open = vi.fn();
    render(<FileExplorer onLoadPage={load} onOpenFile={open} root={projectRoot}
      pages={{ "": page("", [entry("docs", "directory")]), docs: page("docs", [entry("docs/a.md", "file")]) }} />);
    const folder = screen.getByRole("treeitem", { name: /^docs / });
    fireEvent.click(within(folder).getByText("docs"));
    expect(folder).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(load).toHaveBeenCalledWith(projectRoot.target, "docs", 0, 200));
    await act(async () => {});
    fireEvent.keyDown(folder, { key: "Enter" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(folder, { key: " " });
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(2);
    const file = screen.getByRole("treeitem", { name: /^a.md / });
    fireEvent.keyDown(file, { key: "Enter" });
    expect(open).toHaveBeenCalledOnce();
    expect(folder).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  });
  it("renders only tree content without duplicate explorer chrome", () => {
    const { container } = render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file")]) }}
        root={projectRoot}
      />,
    );

    expect(screen.getByRole("tree", { name: projectRoot.label })).toBeVisible();
    expect(container.querySelector(".file-explorer-header")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "搜索" })).not.toBeInTheDocument();
  });

  it("filters the loaded tree while retaining matching ancestor folders", () => {
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{
          "": page("", [entry("docs", "directory"), entry("README.md", "file")]),
          docs: page("docs", [entry("docs/guide.md", "file")]),
        }}
        root={projectRoot}
      />,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "筛选文件" }), {
      target: { value: "guide" },
    });

    const docs = screen.getByRole("treeitem", { name: /^docs / });
    const guide = screen.getByRole("treeitem", { name: /guide\.md/ });
    expect(docs).toHaveAttribute("aria-expanded", "true");
    expect(guide).toBeVisible();
    expect(screen.queryByRole("treeitem", { name: /README\.md/ })).not.toBeInTheDocument();

    docs.focus();
    fireEvent.keyDown(docs, { key: "ArrowRight" });
    expect(guide).toHaveFocus();
  });

  it("opens a selected file in preview and keeps double click for the OS", () => {
    const readme: FileEntryResource = {
      ...entry("README.md", "file", 1_024),
      rootKey: taskRoot.key,
    };
    const rootPage: FilePageResource = {
      ...page("", [readme]),
      rootKey: taskRoot.key,
    };
    const onOpenFile = vi.fn();
    const openWithDefault = vi.fn(async () => ({ status: "opened" as const }));
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(),
      openWithDefault,
      rename: vi.fn(),
      delete: vi.fn(),
    };
    render(
      <FileExplorer
        fileActions={fileActions}
        onLoadPage={vi.fn()}
        onOpenFile={onOpenFile}
        pages={{ "": rootPage }}
        root={taskRoot}
      />,
    );

    const row = screen.getByRole("treeitem", { name: /README\.md/ });
    fireEvent.click(row);
    expect(onOpenFile).toHaveBeenCalledWith(taskRoot, readme);
    fireEvent.doubleClick(row);
    expect(openWithDefault).toHaveBeenCalledWith(taskRoot, "README.md");
  });

  it("reports rename and delete identities to preview state", async () => {
    const entries = ["old.md", "delete.md"].map((relativePath) => ({
      ...entry(relativePath, "file"),
      rootKey: taskRoot.key,
    }));
    const rootPage: FilePageResource = {
      ...page("", entries),
      rootKey: taskRoot.key,
    };
    const onFileRenamed = vi.fn();
    const onFileDeleted = vi.fn();
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(),
      openWithDefault: vi.fn(),
      rename: vi.fn(async () => ({
        status: "renamed" as const,
        relativePath: "new.md",
      })),
      delete: vi.fn(async () => ({ status: "trashed" as const })),
    };
    render(
      <FileExplorer
        fileActions={fileActions}
        onFileDeleted={onFileDeleted}
        onFileRenamed={onFileRenamed}
        onLoadPage={vi.fn()}
        onOpenFile={vi.fn()}
        pages={{ "": rootPage }}
        root={taskRoot}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /old\.md/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const renameInput = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(renameInput, { target: { value: "new.md" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => expect(onFileRenamed).toHaveBeenCalledWith(
      taskRoot.key,
      "old.md",
      "new.md",
    ));

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /delete\.md/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    fireEvent.click(within(screen.getByRole("alertdialog", {
      name: "将 delete.md 移到废纸篓？",
    })).getByRole("button", { name: "移到废纸篓" }));
    await waitFor(() => expect(onFileDeleted).toHaveBeenCalledWith(
      taskRoot.key,
      "delete.md",
    ));
  });

  it("keeps a long file extension visible as the name shrinks", () => {
    const longName = "全球及中国智能手机市场深度研究报告最终修订版本.docx";
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry(longName, "file", 1_024)]) }}
        root={projectRoot}
      />,
    );

    const row = screen.getByRole("treeitem", { name: new RegExp(longName) });
    const name = row.querySelector(".file-tree-name");
    expect(name).toHaveAttribute("title", longName);
    expect(name?.querySelector(".file-tree-name-stem")).toHaveTextContent(
      "全球及中国智能手机市场深度研究报告最终修订版本",
    );
    expect(name?.querySelector(".file-tree-name-extension")).toHaveTextContent(".docx");
    expect(row.querySelector("img")).toHaveAttribute("data-file-icon", "word");
    expect(within(row).queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("selects a file without rendering frozen-context controls", () => {
    const readme = entry("README.md", "file", 1_024);
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [readme]) }}
        root={projectRoot}
      />,
    );

    const row = screen.getByRole("treeitem", { name: /README\.md/ });
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(within(row).queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("exports files and directories as internal attachment drag payloads", () => {
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("docs", "directory"), entry("README.md", "file", 1_024)]) }}
        root={projectRoot}
      />,
    );
    const setData = vi.fn();
    const transfer = { effectAllowed: "none", setData };
    const file = screen.getByRole("treeitem", { name: /README\.md/ });
    const directory = screen.getByRole("treeitem", { name: /^docs / });

    expect(file).toHaveAttribute("draggable", "true");
    expect(directory).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(file, { dataTransfer: transfer });
    expect(setData).toHaveBeenLastCalledWith(
      "application/x-catalyst-project-entries",
      JSON.stringify({ paths: ["D:/private/catalyst/README.md"], version: 1 }),
    );
    fireEvent.dragStart(directory, { dataTransfer: transfer });
    expect(setData).toHaveBeenLastCalledWith(
      "application/x-catalyst-project-entries",
      JSON.stringify({ paths: ["D:/private/catalyst/docs"], version: 1 }),
    );
    expect(transfer.effectAllowed).toBe("copy");
  });

  it("opens files on double click and exposes file management from the context menu", async () => {
    const openWorkspaceFile = vi.fn(async () => ({ status: "opened" as const }));
    const openWorkspaceFileWith = vi.fn(async () => ({ status: "opened" as const }));
    const revealTurnAttachment = vi.fn(async () => ({ status: "shown" as const }));
    const renameWorkspaceFile = vi.fn(async () => ({
      status: "renamed" as const,
      relativePath: "GUIDE.md",
    }));
    const deleteWorkspaceFile = vi.fn(async () => ({ status: "trashed" as const }));
    const copyFilePath = vi.fn(async () => ({ status: "copied" as const }));
    const copyFileContent = vi.fn(async () => ({ status: "copied" as const, mode: "text" as const }));
    vi.stubGlobal("catalystDesktop", {
      openWorkspaceFile,
      openWorkspaceFileWith,
      revealTurnAttachment,
      renameWorkspaceFile,
      deleteWorkspaceFile,
      copyFilePath,
      copyFileContent,
    });
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file", 1_024)]) }}
        root={projectRoot}
      />,
    );

    const row = screen.getByRole("treeitem", { name: /README\.md/ });
    fireEvent.doubleClick(row);
    expect(openWorkspaceFileWith).toHaveBeenCalledWith(
      projectRoot.target,
      "README.md",
    );

    fireEvent.contextMenu(row, { clientX: 80, clientY: 120 });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "用默认程序打开",
      "打开方式…",
      "复制路径",
      "复制文件内容",
      "在文件夹中显示",
      "重命名",
      "删除",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "打开方式…" }));
    expect(openWorkspaceFileWith).toHaveBeenLastCalledWith(
      projectRoot.target,
      "README.md",
    );

    fireEvent.contextMenu(row, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "用默认程序打开" }));
    expect(openWorkspaceFile).toHaveBeenCalledWith(projectRoot.target, "README.md");

    fireEvent.contextMenu(row, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    expect(copyFilePath).toHaveBeenCalledWith("D:/private/catalyst/README.md");

    fireEvent.contextMenu(row, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制文件内容" }));
    expect(copyFileContent).toHaveBeenCalledWith("D:/private/catalyst/README.md");

    fireEvent.contextMenu(row, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件夹中显示" }));
    expect(revealTurnAttachment).toHaveBeenCalledWith(
      "D:/private/catalyst/README.md",
    );

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("textbox", { name: "新名称" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "新名称" })).not.toBeInTheDocument();
    });

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(screen.getByRole("dialog", { name: "重命名 README.md" })).toBeVisible();
    const retryInput = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(retryInput, { target: { value: "GUIDE.md" } });
    fireEvent.keyDown(retryInput, { key: "Enter" });
    await waitFor(() => expect(renameWorkspaceFile).toHaveBeenCalledWith(
      projectRoot.target,
      "README.md",
      "GUIDE.md",
    ));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "重命名 README.md" })).not.toBeInTheDocument();
    });

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const deleteDialog = screen.getByRole("alertdialog", {
      name: "将 README.md 移到废纸篓？",
    });
    expect(deleteWorkspaceFile).not.toHaveBeenCalled();
    fireEvent.click(within(deleteDialog).getByRole("button", { name: "取消" }));
    expect(deleteWorkspaceFile).not.toHaveBeenCalled();

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    fireEvent.click(within(screen.getByRole("alertdialog", {
      name: "将 README.md 移到废纸篓？",
    })).getByRole("button", { name: "移到废纸篓" }));
    await waitFor(() => expect(deleteWorkspaceFile).toHaveBeenCalledWith(
      projectRoot.target,
      "README.md",
    ));
  });

  it("offers directories the entry actions their host can actually perform", async () => {
    const revealTurnAttachment = vi.fn(async () => ({ status: "shown" as const }));
    const deleteWorkspaceFile = vi.fn(async () => ({ status: "trashed" as const }));
    const copyFilePath = vi.fn(async () => ({ status: "copied" as const }));
    vi.stubGlobal("catalystDesktop", { revealTurnAttachment, deleteWorkspaceFile, copyFilePath });
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("sources", "directory")]) }}
        root={projectRoot}
      />,
    );

    const row = screen.getByRole("treeitem", { name: /sources/ });
    fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
    const menu = screen.getByRole("menu", { name: "sources 文件夹操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "复制路径",
      "在文件夹中显示",
      "重命名",
      "删除",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制路径" }));
    expect(copyFilePath).toHaveBeenCalledWith("D:/private/catalyst/sources");

    fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件夹中显示" }));
    expect(revealTurnAttachment).toHaveBeenCalledWith("D:/private/catalyst/sources");

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "将 sources 移到废纸篓？" });
    expect(dialog).toHaveTextContent("该文件夹及其中的全部内容会被移到系统废纸篓。");
    fireEvent.click(within(dialog).getByRole("button", { name: "移到废纸篓" }));
    await waitFor(() => expect(deleteWorkspaceFile).toHaveBeenCalledWith(
      projectRoot.target,
      "sources",
    ));
  });

  it("limits the root row to revealing the workspace it cannot rename or trash", () => {
    const revealTurnAttachment = vi.fn(async () => ({ status: "shown" as const }));
    const copyFilePath = vi.fn(async () => ({ status: "copied" as const }));
    vi.stubGlobal("catalystDesktop", { revealTurnAttachment, copyFilePath });
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file", 1_024)]) }}
        root={taskRoot}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("treeitem", { name: taskRoot.label }),
      { clientX: 12, clientY: 20 },
    );
    const menu = screen.getByRole("menu", { name: "任务文件 文件夹操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "复制路径",
      "在文件夹中显示",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制路径" }));
    expect(copyFilePath).toHaveBeenCalledWith("C:/managed/thread-1/w");

    fireEvent.contextMenu(
      screen.getByRole("treeitem", { name: taskRoot.label }),
      { clientX: 12, clientY: 20 },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件夹中显示" }));
    expect(revealTurnAttachment).toHaveBeenCalledWith("C:/managed/thread-1/w");
  });

  it("keeps a renamed directory expanded and reloads its moved branches", async () => {
    const loadPage = vi.fn(async () => undefined);
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(),
      openWithDefault: vi.fn(),
      rename: vi.fn(async () => ({ status: "renamed" as const, relativePath: "refs" })),
      delete: vi.fn(async () => ({ status: "trashed" as const })),
    };
    const before = {
      "": page("", [entry("sources", "directory")]),
      sources: page("sources", [entry("sources/notes", "directory")]),
      "sources/notes": page("sources/notes", [entry("sources/notes/raw.md", "file")]),
    };
    const { rerender } = render(
      <FileExplorer
        fileActions={fileActions}
        onLoadPage={loadPage}
        pages={before}
        root={projectRoot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "展开 sources" }));
    fireEvent.click(screen.getByRole("button", { name: "展开 notes" }));
    expect(screen.getByRole("treeitem", { name: /raw\.md/ })).toBeInTheDocument();
    loadPage.mockClear();

    // A nested row owns its own menu instead of the enclosing directory's.
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /raw\.md/ }));
    const nested = screen.getByRole("menu", { name: "raw.md 文件操作" });
    expect(within(nested).getAllByRole("menuitem")).not.toHaveLength(0);
    fireEvent.keyDown(nested, { key: "Escape" });

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /sources/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(input, { target: { value: "refs" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "refs", 0, 200);
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "refs/notes", 0, 200);
    });

    rerender(
      <FileExplorer
        fileActions={fileActions}
        onLoadPage={loadPage}
        pages={{
          "": page("", [entry("refs", "directory")]),
          refs: page("refs", [entry("refs/notes", "directory")]),
          "refs/notes": page("refs/notes", [entry("refs/notes/raw.md", "file")]),
        }}
        root={projectRoot}
      />,
    );
    expect(screen.getByRole("treeitem", { name: /refs/ }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("treeitem", { name: /raw\.md/ })).toBeInTheDocument();
  });

  it.each(["root switch", "unmount"])("ignores a pending directory rename after %s", async (transition) => {
    let finishRename!: (result: { status: "renamed"; relativePath: string }) => void;
    const rename = vi.fn(() => new Promise<{ status: "renamed"; relativePath: string }>((resolve) => {
      finishRename = resolve;
    }));
    const onLoadPage = vi.fn(async () => undefined);
    const onFileRenamed = vi.fn();
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(), open: vi.fn(), openWithDefault: vi.fn(), rename, delete: vi.fn(),
    };
    const pages = {
      "": page("", [entry("sources", "directory")]),
      sources: page("sources", [entry("sources/raw.md", "file")]),
    };
    const view = render(<FileExplorer fileActions={fileActions} onLoadPage={onLoadPage}
      onFileRenamed={onFileRenamed} pages={pages} root={projectRoot} />);
    fireEvent.click(screen.getByRole("button", { name: "展开 sources" }));
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^sources / }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(input, { target: { value: "refs" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(rename).toHaveBeenCalledOnce());

    if (transition === "root switch") {
      view.rerender(<FileExplorer fileActions={fileActions} onLoadPage={onLoadPage}
        onFileRenamed={onFileRenamed} pages={pages} root={taskRoot} />);
    } else {
      view.unmount();
    }
    onLoadPage.mockClear();
    await act(async () => finishRename({ status: "renamed", relativePath: "refs" }));
    expect(onFileRenamed).not.toHaveBeenCalled();
    expect(onLoadPage).not.toHaveBeenCalled();
  });

  it("shows the exact native diagnostic when a file action fails", async () => {
    const failure = new LocalApiError(0, {
      code: "workspace_file_open_failed",
      message: "The workspace file could not be opened.",
      diagnostic: {
        source: "electron",
        rawCode: "EACCES",
        rawMessage: "access denied by workspace ACL",
        rawAction: null,
      },
    });
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(async () => { throw failure; }),
      openWithDefault: vi.fn(async () => ({ status: "cancelled" as const })),
      rename: vi.fn(async () => ({ status: "renamed" as const, relativePath: "README.md" })),
      delete: vi.fn(async () => ({ status: "trashed" as const })),
    };
    render(
      <FileExplorer
        fileActions={fileActions}
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file", 1_024)]) }}
        root={projectRoot}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /README\.md/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "用默认程序打开" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "workspace_file_open_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("access denied by workspace ACL");
  });

  it("holds the rename dialog open until the rename resolves", async () => {
    let resolveRename!: (result: { status: "renamed"; relativePath: string }) => void;
    const rename = vi.fn(() => new Promise<{ status: "renamed"; relativePath: string }>((resolve) => {
      resolveRename = resolve;
    }));
    const onFileRenamed = vi.fn();
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(async () => ({ status: "opened" as const })),
      openWithDefault: vi.fn(async () => ({ status: "cancelled" as const })),
      rename,
      delete: vi.fn(async () => ({ status: "trashed" as const })),
    };
    render(
      <FileExplorer
        fileActions={fileActions}
        onFileRenamed={onFileRenamed}
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file", 1_024)]) }}
        root={projectRoot}
      />,
    );
    const row = screen.getByRole("treeitem", { name: /README\.md/ });
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(input, { target: { value: "GUIDE.md" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(rename).toHaveBeenCalledOnce());

    expect(screen.getByRole("dialog", { name: "重命名 README.md" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "新名称" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存名称" })).toBeDisabled();
    expect(onFileRenamed).not.toHaveBeenCalled();

    resolveRename({ status: "renamed", relativePath: "GUIDE.md" });
    await waitFor(() => expect(onFileRenamed).toHaveBeenCalledWith(
      projectRoot.key,
      "README.md",
      "GUIDE.md",
    ));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "重命名 README.md" })).not.toBeInTheDocument();
    });
  });

  it("keeps a failed rename in the dialog with its native diagnostic", async () => {
    const failure = new LocalApiError(0, {
      code: "workspace_file_rename_failed",
      message: "The workspace file could not be renamed.",
      diagnostic: {
        source: "electron",
        rawCode: "EEXIST",
        rawMessage: "project entry already exists",
        rawAction: null,
      },
    });
    const fileActions: WorkspaceFileActions = {
      readBytes: vi.fn(),
      open: vi.fn(),
      openWithDefault: vi.fn(),
      rename: vi.fn(async () => { throw failure; }),
      delete: vi.fn(async () => ({ status: "trashed" as const })),
    };
    render(
      <FileExplorer
        fileActions={fileActions}
        onLoadPage={vi.fn()}
        pages={{ "": page("", [entry("README.md", "file", 1_024)]) }}
        root={projectRoot}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /README\.md/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "新名称" });
    fireEvent.change(input, { target: { value: "GUIDE.md" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const dialog = await screen.findByRole("dialog", { name: "重命名 README.md" });
    expect(await within(dialog).findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "workspace_file_rename_failed",
    );
    expect(within(dialog).getByLabelText("原始错误信息"))
      .toHaveTextContent("project entry already exists");
  });

  it("loads the Project root when the initial invalidation snapshot has no changes", async () => {
    const loadPage = vi.fn(async () => undefined);

    render(
      <FileExplorer
        invalidation={{
          rootKey: `project:${project.id}`,
          revision: 0,
          changedPaths: [],
          fullRescan: false,
        }}
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );

    await waitFor(() => expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 0, 200));
  });

  it("loads only the root initially and refreshes cached directories when expanded again", async () => {
    const loadPage = vi.fn(async () => undefined);
    const root = page("", [entry("docs", "directory"), entry("README.md", "file", 1_024)]);
    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );

    await waitFor(() => expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 0, 200));
    expect(loadPage).toHaveBeenCalledTimes(1);

    rerender(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{ "": root }}
        root={projectRoot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "展开 docs" }));
    await waitFor(() => expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "docs", 0, 200));

    const docs = page("docs", [entry("docs/guide.md", "file", 2_048)]);
    rerender(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{ "": root, docs }}
        root={projectRoot}
      />,
    );
    expect(screen.getByRole("treeitem", { name: /guide\.md/ })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "收起 docs" }));
    fireEvent.click(screen.getByRole("button", { name: "展开 docs" }));
    await waitFor(() => expect(loadPage).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("treeitem", { name: /guide\.md/ })).toBeVisible();
  });

  it("appends pagination through the authoritative cache and never emits duplicate rows", async () => {
    const loadPage = vi.fn(async () => undefined);
    const first = page("", [entry("a.ts", "file", 10)], 1);
    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{ "": first }}
        root={projectRoot}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 1, 200);

    rerender(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{
          "": page("", [entry("a.ts", "file", 10), entry("a.ts", "file", 10), entry("b.ts", "file", 20)]),
        }}
        root={projectRoot}
      />,
    );
    expect(screen.getAllByRole("treeitem", { name: /a\.ts/ })).toHaveLength(1);
    expect(screen.getByRole("treeitem", { name: /b\.ts/ })).toBeVisible();
  });

  it("allows the same pagination offset again after an offset-zero refresh generation", async () => {
    const loadPage = vi.fn(async (
      _target: FileRootDescriptor["target"],
      _directory: string,
      _offset: number,
      _limit: number,
    ) => undefined);
    const first = page("", [entry("a.ts", "file")], 1);
    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{ "": first }}
        root={projectRoot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 1, 200);

    rerender(
      <FileExplorer
        invalidation={{
          rootKey: `project:${project.id}`,
          revision: 1,
          changedPaths: ["a.ts"],
          fullRescan: false,
        }}
        onLoadPage={loadPage}
        pages={{ "": first }}
        root={projectRoot}
      />,
    );
    await waitFor(() => expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 0, 200));

    rerender(
      <FileExplorer
        invalidation={{
          rootKey: `project:${project.id}`,
          revision: 1,
          changedPaths: ["a.ts"],
          fullRescan: false,
        }}
        onLoadPage={loadPage}
        pages={{ "": { ...first, revision: "root-2" } }}
        root={projectRoot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(loadPage.mock.calls.filter((call) => call[2] === 1)).toHaveLength(2);
  });

  it("puts roving focus and keyboard selection on semantic treeitems", () => {
    render(
      <FileExplorer
        onLoadPage={vi.fn()}
        pages={{
          "": page("", [entry("src", "directory"), entry("README.md", "file", 1_024)]),
          src: page("src", [entry("src/index.ts", "file", 2_048)]),
        }}
        root={projectRoot}
      />,
    );

    const tree = screen.getByRole("tree", { name: projectRoot.label });
    const root = within(tree).getByRole("treeitem", { name: /Cata/ });
    const src = within(tree).getByRole("treeitem", { name: /src/ });
    expect(root).toHaveAttribute("aria-level", "1");
    expect(root).toHaveAttribute("aria-expanded", "true");
    expect(root).toHaveAttribute("aria-selected", "false");
    expect(root).toHaveAttribute("tabindex", "0");
    expect(src).toHaveAttribute("aria-level", "2");
    expect(src).toHaveAttribute("aria-expanded", "false");
    expect(src).toHaveAttribute("aria-selected", "false");
    expect(src).toHaveAttribute("tabindex", "-1");
    expect(within(src).queryByRole("button", { name: "选择 src" })).not.toBeInTheDocument();
    const expandSrc = within(src).getByRole("button", { name: "展开 src" });
    expect(expandSrc).toHaveAttribute("tabindex", "-1");
    expect(within(tree).queryByText("1 KB")).not.toBeInTheDocument();
    expect(within(tree).getByRole("treeitem", {
      name: "README.md 1 KB 2024/01/01",
    })).toBeVisible();

    fireEvent.click(expandSrc);
    expect(src).toHaveFocus();
    expect(expandSrc).not.toHaveFocus();
    fireEvent.click(within(src).getByRole("button", { name: "收起 src" }));

    root.focus();
    fireEvent.keyDown(root, { key: "ArrowDown" });
    expect(src).toHaveFocus();
    expect(root).toHaveAttribute("tabindex", "-1");
    expect(src).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(src).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    const index = screen.getByRole("treeitem", { name: /index\.ts/ });
    expect(index).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(src).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    const readme = screen.getByRole("treeitem", { name: /README\.md/ });
    expect(readme).toHaveFocus();
    fireEvent.keyDown(readme, { key: "Enter" });
    expect(readme).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(root).toHaveFocus();
  });

  it("exposes loading, empty, and error states", async () => {
    let rejectLoad: ((reason?: unknown) => void) | undefined;
    const loadPage = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectLoad = reject;
    }));
    const root = page("", [entry("empty", "directory"), entry("src/main.ts", "file", 2_048)]);
    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{ "": root, empty: page("empty", []) }}
        root={projectRoot}
      />,
    );

    fireEvent.click(screen.getByRole("treeitem", { name: /^main\.ts/ }));
    fireEvent.click(screen.getByRole("treeitem", { name: /^empty/ }));
    expect(screen.getByText("此文件夹为空")).toBeVisible();

    rerender(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{}}
        root={{
          ...projectRoot,
          key: "project:project-2",
          label: "项目文件 · Other",
          target: { type: "project", projectId: "project-2" },
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("正在加载文件");
    rejectLoad?.(new Error("offline"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("无法加载文件"));
  });

  it("refreshes only visible affected branches and resets visible pages after a full rescan", async () => {
    const loadPage = vi.fn(async () => undefined);
    const pages = {
      "": page("", [entry("src", "directory"), entry("docs", "directory")]),
      src: page("src", [entry("src/index.ts", "file")]),
      docs: page("docs", [entry("docs/guide.md", "file")]),
    };
    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={pages}
        root={projectRoot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "展开 src" }));
    loadPage.mockClear();

    const partial: FileInvalidationResource = {
      rootKey: `project:${project.id}`,
      revision: 1,
      changedPaths: ["src/index.ts", "docs/guide.md"],
      fullRescan: false,
    };
    rerender(
      <FileExplorer
        invalidation={partial}
        onLoadPage={loadPage}
        pages={pages}
        root={projectRoot}
      />,
    );
    await waitFor(() => {
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 0, 200);
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "src", 0, 200);
    });
    expect(loadPage).not.toHaveBeenCalledWith(projectRoot.target, "docs", 0, 200);
    // src finished its refresh, so it is no longer pending even though the reload returned the
    // same revision; docs was never refreshed and stays marked until it is expanded.
    expect(screen.getByRole("treeitem", { name: /src/ })).not.toHaveAttribute("data-stale");
    expect(screen.getByRole("treeitem", { name: /docs/ })).toHaveAttribute("data-stale", "true");

    loadPage.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "展开 docs" }));
    await waitFor(() => expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "docs", 0, 200));

    loadPage.mockClear();
    const full = { ...partial, revision: 2, fullRescan: true, changedPaths: [] };
    rerender(
      <FileExplorer
        invalidation={full}
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );
    await waitFor(() => {
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "", 0, 200);
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "src", 0, 200);
      expect(loadPage).toHaveBeenCalledWith(projectRoot.target, "docs", 0, 200);
    });
  });

  it("coalesces forced root reloads while the first request is pending", async () => {
    const loadPage = vi.fn(() => new Promise<void>(() => undefined));
    const rootPage = page("", [entry("README.md", "file")]);
    const invalidation: FileInvalidationResource = {
      rootKey: projectRoot.key,
      revision: 1,
      changedPaths: ["README.md"],
      fullRescan: false,
    };
    const { rerender } = render(
      <FileExplorer
        invalidation={invalidation}
        onLoadPage={loadPage}
        pages={{ "": rootPage }}
        root={projectRoot}
      />,
    );
    await waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));

    rerender(
      <FileExplorer
        invalidation={invalidation}
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );

    rerender(
      <FileExplorer
        invalidation={invalidation}
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );
    await Promise.resolve();
    expect(loadPage).toHaveBeenCalledTimes(1);
  });

  it("waits for the next root expansion after an automatic load fails", async () => {
    const loadPage = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => new Promise<void>(() => undefined));

    const { rerender } = render(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载文件");
    rerender(
      <FileExplorer
        onLoadPage={loadPage}
        pages={{}}
        root={projectRoot}
      />,
    );
    await Promise.resolve();
    expect(loadPage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: `收起 ${projectRoot.label}` }));
    fireEvent.click(screen.getByRole("button", { name: `展开 ${projectRoot.label}` }));
    await waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  });
});
