// Boundary: Workbench Renderer file browser; delegates filesystem mutations to the Electron bridge.

import { ChevronDown, ChevronRight, RefreshCw, Search } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  FileEntryResource,
  FileInvalidationResource,
  FilePageResource,
  FileRootDescriptor,
  FileRootTarget,
} from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import {
  copyArtifactContent,
  copyArtifactPath,
  revealArtifact,
} from "../../platform/artifact-open";
import { recordFailure } from "../../platform/error-diagnostics";
import { isNativeFailureResult, nativeOperationError } from "../../platform/native-failure";
import { writeProjectEntryDrag } from "../../platform/project-entry-drag";
import {
  type WorkspaceFileActions,
  workspaceFileActions,
  onOfficeFileSaved,
} from "../../platform/workspace-files";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { CwSpinner, LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { LibrarySaveMenuItems } from "../library/LibraryContext";
import { RenameDialog } from "../workspace/RenameDialog";
import { FileTypeIcon } from "./FileTypeIcon";
import { comparableWorkspacePath } from "./file-roots";
import { ROOT_NODE, uniqueEntries, wasRemovedFromPages } from "./file-tree-model";
import { useFileTree, type FileTreeOptions, type FileTreeViewState } from "./useFileTree";
import "./files.css";

export interface FileExplorerProps {
  refreshContext?: string;
  active?: boolean;
  viewState?: FileTreeViewState;
  refreshVersion?: number;
  onRefreshDirectory?: FileTreeOptions["onRefreshDirectory"];
  fileActions?: WorkspaceFileActions;
  invalidation?: FileInvalidationResource;
  onFileDeleted?: (rootKey: string, relativePath: string) => void;
  onFileRenamed?: (rootKey: string, from: string, to: string) => void;
  onLoadPage: (
    target: FileRootTarget,
    directory: string,
    offset: number,
    limit: number,
  ) => Promise<unknown> | unknown;
  onOpenFile?: (root: FileRootDescriptor, entry: FileEntryResource) => void;
  pageSize?: number;
  pages: Record<string, FilePageResource>;
  root: FileRootDescriptor;
}

/** A null item targets the root row, which owns no workspace entry. */
type FileContextMenu = {
  item: FileEntryResource | null;
  x: number;
  y: number;
};

export function FileExplorer({
  refreshContext,
  active = true,
  viewState,
  refreshVersion,
  onRefreshDirectory,
  fileActions = workspaceFileActions,
  invalidation,
  onFileDeleted,
  onFileRenamed,
  onLoadPage,
  onOpenFile,
  pageSize = 200,
  pages,
  root,
}: FileExplorerProps) {
  const [activeNode, setActiveNode] = useState(viewState?.activeNode ?? ROOT_NODE);
  const [selectedNode, setSelectedNode] = useState<string | null>(viewState?.selectedNode ?? null);
  const [contextMenu, setContextMenu] = useState<FileContextMenu | null>(null);
  const [deleting, setDeleting] = useState<FileEntryResource | null>(null);
  const [renaming, setRenaming] = useState<FileEntryResource | null>(null);
  const [operationFailure, setOperationFailure] = useState<AppFailure | null>(null);
  const operationGeneration = useRef(0);
  const operationLifecycle = useRef(0);
  const sectionRef = useRef<HTMLElement>(null);
  const restoreScroll = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const scroll = sectionRef.current?.closest<HTMLElement>(".workspace-explorer-body");
    if (!scroll || !viewState) return;
    const pending = viewState.scrollTop ?? 0;
    let restoring = true;
    restoreScroll.current = () => {
      if (!restoring) return;
      scroll.scrollTop = pending;
      // Recovered pages can arrive after mount. Keep the desired position while
      // the browser clamps it to the height of the still-incomplete tree.
      if (Math.abs(scroll.scrollTop - pending) < 1) restoring = false;
    };
    const rememberScroll = () => {
      if (!restoring) viewState.scrollTop = scroll.scrollTop;
    };
    const acceptUserScroll = () => {
      restoring = false;
      rememberScroll();
    };
    scroll.addEventListener("scroll", rememberScroll);
    const intentEvents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const event of intentEvents) scroll.addEventListener(event, acceptUserScroll);
    restoreScroll.current();
    return () => {
      restoreScroll.current = null;
      scroll.removeEventListener("scroll", rememberScroll);
      for (const event of intentEvents) scroll.removeEventListener(event, acceptUserScroll);
    };
  }, [viewState]);
  useEffect(() => {
    if (viewState) Object.assign(viewState, { activeNode, selectedNode });
  }, [activeNode, selectedNode, viewState]);
  const rowRefs = useRef(new Map<string, HTMLElement>());

  useEffect(() => {
    setActiveNode(viewState?.activeNode ?? ROOT_NODE);
    setSelectedNode(viewState?.selectedNode ?? null);
    setContextMenu(null);
    setDeleting(null);
    setRenaming(null);
    setOperationFailure(null);
    operationGeneration.current += 1;
    operationLifecycle.current += 1;
    return () => {
      operationLifecycle.current += 1;
    };
  }, [root.key]);

  const contextMenuAnchor = useMemo(() => ({
    getBoundingClientRect: () => DOMRect.fromRect({
      height: 0,
      width: 0,
      x: contextMenu?.x ?? 0,
      y: contextMenu?.y ?? 0,
    }),
  }), [contextMenu?.x, contextMenu?.y]);

  const {
    errors,
    filter,
    filterMatches,
    isDirectoryExpanded,
    load,
    loading,
    changeFilter,
    retargetDirectory,
    forgetDirectory,
    stale,
    toggle,
    visibleNodes,
    visibleDirectories,
  } = useFileTree({ active, invalidation, onLoadPage, pageSize, pages, root, viewState, refreshVersion, onRefreshDirectory });
  useLayoutEffect(() => {
    restoreScroll.current?.();
  }, [pages, visibleNodes]);
  useEffect(() => onOfficeFileSaved((saved) => {
    if (!refreshContext || !saved.refreshContexts.includes(refreshContext)) return;
    const parent = parentDirectory(comparableWorkspacePath(saved.filePath));
    const directory = visibleDirectories.find((directory) =>
      comparableWorkspacePath(workspaceEntryAbsolutePath(root.displayPath, directory)) === parent);
    // Host identity is only a refresh hint. The directory read retains Backend authorization.
    if (directory !== undefined) load(directory, 0, true);
  }), [load, refreshContext, root.displayPath, visibleDirectories]);

  const treeActiveNode = visibleNodes.some((node) => node.id === activeNode)
    ? activeNode
    : ROOT_NODE;

  const focusNode = useCallback((id: string) => {
    setActiveNode(id);
    rowRefs.current.get(id)?.focus();
  }, []);

  const previousPages = useRef<Record<string, FilePageResource>>({});
  useEffect(() => {
    const removed = Object.entries(previousPages.current).flatMap(([directory, before]) => {
      const after = pages[directory];
      if (!after || after === before || after.nextOffset !== null) return [];
      return before.entries.filter((entry) =>
        !after.entries.some((next) => next.relativePath === entry.relativePath));
    });
    const before = previousPages.current;
    previousPages.current = pages;
    for (const entry of removed) if (entry.kind === "directory") forgetDirectory(entry.relativePath);
    const wasRemoved = (path: string | null) => path !== null && wasRemovedFromPages(path, before, pages);
    if (wasRemoved(selectedNode)) setSelectedNode(null);
    if (wasRemoved(activeNode)) {
      let parent = parentDirectory(activeNode);
      while (parent && !visibleNodes.some((node) => node.id === parent)) parent = parentDirectory(parent);
      const target = parent || ROOT_NODE;
      setActiveNode(target);
      if (active && (document.activeElement === document.body || sectionRef.current?.contains(document.activeElement))) {
        rowRefs.current.get(target)?.focus();
      }
    }
  }, [active, activeNode, forgetDirectory, pages, selectedNode, visibleNodes]);

  const selectNode = useCallback((id: string) => {
    setSelectedNode(id);
    focusNode(id);
  }, [focusNode]);

  const runFileAction = useCallback(<T,>(
    action: () => Promise<T>,
    fallback: AppFailure,
    onSuccess?: (result: T) => void,
  ) => {
    const generation = ++operationGeneration.current;
    const lifecycle = operationLifecycle.current;
    setOperationFailure(null);
    void (async () => action())().then((result) => {
      if (lifecycle !== operationLifecycle.current) return;
      if (isNativeFailureResult(result)) throw nativeOperationError(result, fallback);
      onSuccess?.(result);
    }).catch((error) => {
      recordFailure("file.action", error);
      if (lifecycle === operationLifecycle.current
        && generation === operationGeneration.current) {
        setOperationFailure(toAppFailure(error, fallback));
      }
    });
  }, []);

  const submitRename = useCallback(async (item: FileEntryResource, name: string) => {
    const lifecycle = operationLifecycle.current;
    const previousPath = item.relativePath;
    const result = await fileActions.rename(root, previousPath, name);
    if (lifecycle !== operationLifecycle.current) return;
    if (item.kind === "directory") retargetDirectory(previousPath, result.relativePath);
    onFileRenamed?.(root.key, previousPath, result.relativePath);
    setSelectedNode(result.relativePath);
    load(parentDirectory(previousPath), 0, true);
  }, [fileActions, load, onFileRenamed, retargetDirectory, root]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.currentTarget !== event.target) return;
    const index = visibleNodes.findIndex((node) => node.id === id);
    const node = visibleNodes[index];
    if (!node) return;
    const directory = node.id === ROOT_NODE ? "" : node.entry?.relativePath;
    const isDirectory = node.id === ROOT_NODE || node.entry?.kind === "directory";
    switch (event.key) {
      case "ArrowDown":
        if (index < visibleNodes.length - 1) focusNode(visibleNodes[index + 1].id);
        break;
      case "ArrowUp":
        if (index > 0) focusNode(visibleNodes[index - 1].id);
        break;
      case "Home":
        focusNode(visibleNodes[0].id);
        break;
      case "End":
        focusNode(visibleNodes.at(-1)?.id ?? ROOT_NODE);
        break;
      case "ArrowRight":
        if (!isDirectory || directory === undefined) return;
        if (!isDirectoryExpanded(directory)) toggle(directory);
        else if (visibleNodes[index + 1]?.parentId === id) focusNode(visibleNodes[index + 1].id);
        break;
      case "ArrowLeft":
        if (isDirectory && directory !== undefined && isDirectoryExpanded(directory)) toggle(directory);
        else if (node.parentId) focusNode(node.parentId);
        break;
      case "Enter":
      case " ":
        selectNode(id);
        if (isDirectory && directory !== undefined) toggle(directory);
        else if (node.entry) {
          onOpenFile?.(root, node.entry);
          load(parentDirectory(node.entry.relativePath), 0, true);
        }
        break;
      default:
        return;
    }
    event.preventDefault();
  }, [focusNode, isDirectoryExpanded, load, onOpenFile, root, selectNode, toggle, visibleNodes]);

  const renderDirectoryContents = (directory: string, parentId: string, level: number) => {
    if (!isDirectoryExpanded(directory)) return null;
    const page = pages[directory];
    const failure = errors[directory] ? (
      <div className="file-tree-state is-error" role="alert">无法加载文件，下次打开时重试</div>
    ) : null;
    if (!page) {
      if (failure) return failure;
      return loading.has(directory) ? (
        <LoadingView className="file-tree-state" label="正在加载文件…" variant="inline" />
      ) : null;
    }
    const entries = uniqueEntries(page.entries).filter(
      (item) => filterMatches?.paths.has(item.relativePath) ?? true,
    );
    return (
      <div
        className={directory ? "file-tree-group" : undefined}
        role="group"
        style={directory ? { "--file-level": level } as React.CSSProperties : undefined}
      >
        {failure}
        {entries.length === 0 ? (
          <div className="file-tree-state is-empty">
            {filterMatches ? "未找到匹配文件" : "此文件夹为空"}
          </div>
        ) : entries.map((item) => renderEntry(item, parentId, level))}
        {page.nextOffset !== null ? (
          <button
            className="file-tree-more"
            disabled={loading.has(directory)}
            onClick={() => load(directory, page.nextOffset ?? 0)}
            type="button"
          >
            {loading.has(directory) ? <><CwSpinner size={12} />正在加载…</> : "加载更多"}
          </button>
        ) : null}
      </div>
    );
  };

  const renderEntry = (item: FileEntryResource, parentId: string, level: number) => {
    const directory = item.relativePath;
    const isDirectory = item.kind === "directory";
    const isExpanded = isDirectory && isDirectoryExpanded(directory);
    const label = `${item.name}${item.kind === "file" ? ` ${formatSize(item.size)}` : ""}${item.modifiedAt ? ` ${formatDate(item.modifiedAt)}` : ""}`;
    return (
      <div
        aria-expanded={isDirectory ? isExpanded : undefined}
        aria-label={label}
        aria-level={level}
        aria-selected={selectedNode === directory}
        data-stale={stale.has(directory) ? "true" : undefined}
        draggable
        key={directory}
        onClick={(event) => {
          if (isTreeItemSelectionClick(event.currentTarget, event.target)) {
            selectNode(directory);
            if (item.kind === "directory") toggle(directory);
            else {
              onOpenFile?.(root, item);
              load(parentDirectory(directory), 0, true);
            }
          }
        }}
        onFocus={(event) => {
          if (event.currentTarget === event.target) setActiveNode(directory);
        }}
        onKeyDown={(event) => handleKeyDown(event, directory)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setSelectedNode(directory);
          setContextMenu({ item, x: event.clientX, y: event.clientY });
        }}
        onDoubleClick={() => {
          if (item.kind === "file") {
            runFileAction(
              () => fileActions.openWithDefault(root, item.relativePath),
              fileOperationFallback("workspace_file_open_with_failed", "无法打开“打开方式”对话框。"),
            );
          }
        }}
        onDragStart={(event) => {
          event.stopPropagation();
          writeProjectEntryDrag(event.dataTransfer, [
            workspaceEntryAbsolutePath(root.displayPath, item.relativePath),
          ]);
        }}
        ref={(element) => setRowRef(rowRefs.current, directory, element)}
        role="treeitem"
        tabIndex={treeActiveNode === directory ? 0 : -1}
      >
        <div className="file-tree-row" style={{ "--file-level": level } as React.CSSProperties}>
          {isDirectory ? (
            <button
              aria-label={`${isExpanded ? "收起" : "展开"} ${item.name}`}
              className="file-tree-expand"
              onClick={(event) => {
                event.stopPropagation();
                focusNode(directory);
                toggle(directory);
              }}
              onMouseDown={(event) => event.preventDefault()}
              tabIndex={-1}
              type="button"
            >
              {isExpanded ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronRight aria-hidden="true" size={14} />}
            </button>
          ) : <span className="file-tree-spacer" />}
          {!isDirectory ? <FileTypeIcon kind={item.kind} name={item.name} /> : null}
          <span className="file-tree-select">
            <FileTreeName kind={item.kind} name={item.name} />
          </span>
          {stale.has(directory) ? <RefreshCw aria-label="正在刷新" className="file-tree-stale" size={12} /> : null}
        </div>
        {isDirectory ? renderDirectoryContents(directory, directory, level + 1) : null}
      </div>
    );
  };

  const menuItem = contextMenu?.item ?? null;
  const menuAbsolutePath = menuItem
    ? workspaceEntryAbsolutePath(root.displayPath, menuItem.relativePath)
    : root.displayPath;

  return (
    <section className="file-explorer" ref={sectionRef}>
      {operationFailure ? (
        <ErrorNotice compact context="文件操作失败" failure={operationFailure} />
      ) : null}
      <label className="file-tree-filter">
        <Search aria-hidden="true" size={14} />
        <input
          aria-label="筛选文件"
          onChange={(event) => changeFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && filter) {
              event.preventDefault();
              changeFilter("");
            }
          }}
          placeholder="筛选文件…"
          type="search"
          value={filter}
        />
      </label>
      <div aria-label={root.label} className="file-tree" role="tree">
        <div
          aria-expanded={isDirectoryExpanded("")}
          aria-label={root.label}
          aria-level={1}
          aria-selected={selectedNode === ROOT_NODE}
          data-stale={stale.has("") ? "true" : undefined}
          onClick={(event) => {
            if (isTreeItemSelectionClick(event.currentTarget, event.target)) {
              selectNode(ROOT_NODE);
              toggle("");
            }
          }}
          onFocus={(event) => {
            if (event.currentTarget === event.target) setActiveNode(ROOT_NODE);
          }}
          onKeyDown={(event) => handleKeyDown(event, ROOT_NODE)}
          onContextMenu={(event) => {
            event.preventDefault();
            setSelectedNode(ROOT_NODE);
            setContextMenu({ item: null, x: event.clientX, y: event.clientY });
          }}
          ref={(element) => setRowRef(rowRefs.current, ROOT_NODE, element)}
          role="treeitem"
          tabIndex={treeActiveNode === ROOT_NODE ? 0 : -1}
        >
          <div className="file-tree-row is-root" style={{ "--file-level": 1 } as React.CSSProperties}>
            <button
              aria-label={`${isDirectoryExpanded("") ? "收起" : "展开"} ${root.label}`}
              className="file-tree-expand"
              onClick={(event) => {
                event.stopPropagation();
                focusNode(ROOT_NODE);
                toggle("");
              }}
              onMouseDown={(event) => event.preventDefault()}
              tabIndex={-1}
              type="button"
            >
              {isDirectoryExpanded("") ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronRight aria-hidden="true" size={14} />}
            </button>
            <span className="file-tree-select">
              <FileTreeName kind="directory" name={root.label} />
            </span>
          </div>
          {renderDirectoryContents("", ROOT_NODE, 2)}
        </div>
      </div>
      {contextMenu ? (
        <CatalystMenu.Root
          onOpenChange={(open) => {
            if (!open) setContextMenu(null);
          }}
          open
        >
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner
              align="start"
              anchor={contextMenuAnchor}
              positionMethod="fixed"
              sideOffset={0}
            >
              <CatalystMenu.Popup
                aria-label={menuItem?.kind === "file"
                  ? `${menuItem.name} 文件操作`
                  : `${menuItem?.name ?? root.label} 文件夹操作`}
                className="catalyst-action-menu"
                finalFocus={false}
              >
          {menuItem?.kind === "file" ? (
            <CatalystMenu.Group>
              <CatalystMenu.Item onClick={() => {
                runFileAction(
                  () => fileActions.open(root, menuItem.relativePath),
                  fileOperationFallback("workspace_file_open_failed", "打开文件失败。"),
                );
              }}>用默认程序打开</CatalystMenu.Item>
              <CatalystMenu.Item onClick={() => {
                runFileAction(
                  () => fileActions.openWithDefault(root, menuItem.relativePath),
                  fileOperationFallback("workspace_file_open_with_failed", "无法打开“打开方式”对话框。"),
                );
              }}>打开方式…</CatalystMenu.Item>
            </CatalystMenu.Group>
          ) : null}
          <CatalystMenu.Group>
            <CatalystMenu.Item onClick={() => {
              runFileAction(
                () => copyArtifactPath(menuAbsolutePath),
                fileOperationFallback("file_copy_path_failed", "复制路径失败。"),
              );
            }}>复制路径</CatalystMenu.Item>
            {menuItem?.kind === "file" ? (
              <CatalystMenu.Item onClick={() => {
                runFileAction(
                  () => copyArtifactContent(menuAbsolutePath),
                  fileOperationFallback("file_copy_content_failed", "复制文件内容失败。"),
                );
              }}>复制文件内容</CatalystMenu.Item>
            ) : null}
          </CatalystMenu.Group>
          <CatalystMenu.Group>
            <CatalystMenu.Item onClick={() => {
              runFileAction(
                () => revealArtifact(menuAbsolutePath),
                fileOperationFallback(
                  "attachment_reveal_failed",
                  menuItem?.kind === "file"
                    ? "无法在文件夹中定位该文件。"
                    : "无法在文件夹中定位该文件夹。",
                ),
              );
            }}>在文件夹中显示</CatalystMenu.Item>
          </CatalystMenu.Group>
          {menuItem?.kind === "file" ? (
            <LibrarySaveMenuItems source={{ kind: "file", absolutePath: menuAbsolutePath }} />
          ) : null}
          {menuItem ? (
            <CatalystMenu.Group>
              <CatalystMenu.Item onClick={() => {
                setRenaming(menuItem);
              }}>重命名</CatalystMenu.Item>
              <CatalystMenu.Item data-destructive="" onClick={() => {
                setDeleting(menuItem);
              }}>删除</CatalystMenu.Item>
            </CatalystMenu.Group>
          ) : null}
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
      ) : null}
      {renaming ? (
        <RenameDialog
          failureContext={renaming.kind === "file" ? "文件重命名失败" : "文件夹重命名失败"}
          fieldLabel="新名称"
          initialValue={renaming.name}
          onClose={() => setRenaming(null)}
          onConfirm={(name) => submitRename(renaming, name)}
          title={`重命名 ${renaming.name}`}
          toFailure={(error) => toAppFailure(error, fileOperationFallback(
            "workspace_file_rename_failed",
            renaming.kind === "file" ? "重命名文件失败。" : "重命名文件夹失败。",
          ))}
        />
      ) : null}
      {deleting ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          open
        >
          <CatalystAlertDialog.Portal>
            <CatalystAlertDialog.Viewport className="dialog-backdrop">
              <CatalystAlertDialog.Popup className="thread-action-dialog">
                <CatalystAlertDialog.Title>
                  将 {deleting.name} 移到废纸篓？
                </CatalystAlertDialog.Title>
                <CatalystAlertDialog.Description>
                  {deleting.kind === "file"
                    ? "该文件会被移到系统废纸篓。"
                    : "该文件夹及其中的全部内容会被移到系统废纸篓。"}
                </CatalystAlertDialog.Description>
                <div className="dialog-actions">
                  <button
                    className="secondary-button"
                    onClick={() => setDeleting(null)}
                    type="button"
                  >
                    取消
                  </button>
                  <button
                    className="primary-button"
                    onClick={() => {
                      const item = deleting;
                      setDeleting(null);
                      runFileAction(() => fileActions.delete(
                        root, item.relativePath,
                      ), fileOperationFallback(
                        "workspace_file_delete_failed",
                        item.kind === "file" ? "删除文件失败。" : "删除文件夹失败。",
                      ), (result) => {
                        if (result.status === "trashed") {
                          onFileDeleted?.(root.key, item.relativePath);
                          setSelectedNode(null);
                          focusNode(parentDirectory(item.relativePath) || ROOT_NODE);
                          load(parentDirectory(item.relativePath), 0, true);
                        }
                      });
                    }}
                    type="button"
                  >
                    移到废纸篓
                  </button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}
    </section>
  );
}

function fileOperationFallback(code: string, message: string): AppFailure {
  return {
    status: null,
    code,
    message,
    action: "请检查文件是否仍然存在以及当前权限后重试。",
    retryable: true,
    diagnostic: null,
  };
}

function FileTreeName({
  kind,
  name,
}: {
  kind: FileEntryResource["kind"];
  name: string;
}) {
  const { extension, stem } = splitFileName(name, kind);
  return (
    <span className="file-tree-name" title={name}>
      <span className="file-tree-name-stem">{stem}</span>
      {extension ? <span className="file-tree-name-extension">{extension}</span> : null}
    </span>
  );
}

function splitFileName(name: string, kind: FileEntryResource["kind"]) {
  if (kind !== "file") return { stem: name, extension: "" };
  const extensionIndex = name.lastIndexOf(".");
  if (extensionIndex <= 0 || extensionIndex === name.length - 1) {
    return { stem: name, extension: "" };
  }
  return {
    stem: name.slice(0, extensionIndex),
    extension: name.slice(extensionIndex),
  };
}

function workspaceEntryAbsolutePath(root: string, relativePath: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${relativePath}`;
}

function setRowRef(
  refs: Map<string, HTMLElement>,
  id: string,
  element: HTMLElement | null,
): void {
  if (element) refs.set(id, element);
  else refs.delete(id);
}

function isTreeItemSelectionClick(treeItem: HTMLElement, target: EventTarget): boolean {
  if (!(target instanceof Element)) return target === treeItem;
  return target.closest('[role="treeitem"]') === treeItem
    && target.closest("button") === null;
}

function formatSize(size: number): string {
  if (size < 1_024) return `${size} B`;
  if (size < 1_048_576) return `${trimDecimal(size / 1_024)} KB`;
  if (size < 1_073_741_824) return `${trimDecimal(size / 1_048_576)} MB`;
  return `${trimDecimal(size / 1_073_741_824)} GB`;
}

function trimDecimal(value: number): string {
  return value >= 10 || Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
    .map((part, index) => index === 0 ? String(part) : String(part).padStart(2, "0"))
    .join("/");
}

function parentDirectory(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}
