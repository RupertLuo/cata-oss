// Boundary: independent file-tree chrome and active-root presentation.

import { Files, Search, X } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import type {
  FileEntryResource,
  FileInvalidationResource,
  FilePageResource,
  FileRootDescriptor,
  FileRootTarget,
} from "../../local-backend/contracts";
import type { WorkspaceFileActions } from "../../platform/workspace-files";
import { DockedSidePanel } from "../../ui/patterns/docked-panel/DockedPanel";
import { useDockedPanelMeasurements } from "../../ui/patterns/docked-panel/useDockedPanelMeasurements";
import { readStoredNavigationRailWidth } from "../workspace/navigation-rail-width";
import { FileExplorer } from "./FileExplorer";
import type { FileTreeOptions, FileTreeViewState } from "./useFileTree";
import {
  maximumExplorerWidth,
  MINIMUM_EXPLORER_WIDTH,
  readExplorerWidth,
  storeExplorerWidth,
} from "./explorer-width";
import { LibraryView } from "../library/LibraryView";
import { useLibrary } from "../library/LibraryContext";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import "./workspace-explorer-panel.css";

export interface WorkspaceExplorerPanelProps {
  refreshContext?: string;
  active?: boolean;
  activeRootKey: string | null;
  fileActions?: WorkspaceFileActions;
  refreshVersions?: Record<string, number>;
  returnVersion?: number;
  viewStates?: Map<string, FileTreeViewState>;
  conversationId?: string | null;
  onRefreshDirectory?: FileTreeOptions["onRefreshDirectory"];
  invalidations: Record<string, FileInvalidationResource>;
  onClose(): void;
  onFileDeleted?: (rootKey: string, relativePath: string) => void;
  onFileRenamed?: (rootKey: string, from: string, to: string) => void;
  onLoadPage(
    target: FileRootTarget,
    directory: string,
    offset: number,
    limit: number,
  ): Promise<unknown> | unknown;
  onOpenFile(root: FileRootDescriptor, entry: FileEntryResource): void;
  onOpenSearch?: () => void;
  onSelectRoot(rootKey: string): void;
  pagesByRoot: Record<string, Record<string, FilePageResource>>;
  roots: FileRootDescriptor[];
  temporaryDraft?: boolean;
}

export function WorkspaceExplorerPanel({
  refreshContext,
  active = true,
  activeRootKey,
  fileActions,
  refreshVersions,
  returnVersion = 0,
  viewStates,
  conversationId,
  onRefreshDirectory,
  invalidations,
  onClose,
  onFileDeleted,
  onFileRenamed,
  onLoadPage,
  onOpenFile,
  onOpenSearch,
  onSelectRoot,
  pagesByRoot,
  roots,
  temporaryDraft = false,
}: WorkspaceExplorerPanelProps) {
  const localViewStates = useRef(new Map<string, FileTreeViewState>());
  const memories = viewStates ?? localViewStates.current;
  const library = useLibrary();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const { compactLayout, panelRef, workspaceWidth } = useDockedPanelMeasurements(
    () => Math.max(0, window.innerWidth - readStoredNavigationRailWidth()),
  );
  const explorerMaximum = maximumExplorerWidth(workspaceWidth);
  const persistWidth = useCallback(
    (width: number) => storeExplorerWidth(width, explorerMaximum),
    [explorerMaximum],
  );
  const activeRoot = roots.find((root) => root.key === activeRootKey) ?? roots[0];

  if (activeRoot && !memories.has(activeRoot.key)) memories.set(activeRoot.key, {});

  return (
    <DockedSidePanel
      aria-label="文件树"
      className={`workspace-explorer-panel${compactLayout ? " is-compact" : ""}`}
      defaultWidth={readExplorerWidth(explorerMaximum)}
      maxWidth={explorerMaximum}
      minWidth={MINIMUM_EXPLORER_WIDTH}
      onWidthChange={persistWidth}
      open
      panelRef={panelRef}
      resizeDisabled={compactLayout}
      resizeLabel="调整文件树宽度"
    >
      <header className="workspace-explorer-header">
        {library ? <CatalystTabs.Root value={libraryOpen ? "library" : "files"} onValueChange={(value) => setLibraryOpen(value === "library")}><CatalystTabs.List aria-label="工作区视图" className="library-workspace-tabs"><CatalystTabs.Tab value="files">文件</CatalystTabs.Tab><CatalystTabs.Tab value="library">资料库</CatalystTabs.Tab></CatalystTabs.List></CatalystTabs.Root> : <span><Files aria-hidden="true" size={15} />文件</span>}
        <div className="workspace-explorer-actions">
          {onOpenSearch ? (
            <button aria-label="搜索文件" onClick={onOpenSearch} type="button">
              <Search aria-hidden="true" size={15} />
            </button>
          ) : null}
          <button aria-label={libraryOpen ? "关闭工作区" : "关闭文件树"} onClick={onClose} type="button">
            <X aria-hidden="true" size={15} />
          </button>
        </div>
      </header>
      {!libraryOpen && roots.length > 1 ? (
        <div aria-label="文件根目录" className="workspace-explorer-roots" role="tablist">
          {roots.map((root) => (
            <button
              aria-selected={root.key === activeRoot?.key}
              key={root.key}
              onClick={() => onSelectRoot(root.key)}
              role="tab"
              type="button"
            >
              {root.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="workspace-explorer-body">
        {libraryOpen ? <LibraryView compact /> : activeRoot ? (
          <FileExplorer
            refreshContext={refreshContext}
            active={active}
            fileActions={fileActions}
            invalidation={invalidations[activeRoot.key]}
            key={`${conversationId ?? ""}:${activeRoot.key}`}
            viewState={memories.get(activeRoot.key)}
            onRefreshDirectory={onRefreshDirectory}
            refreshVersion={refreshVersions ? (refreshVersions[activeRoot.key] ?? 0) + returnVersion : undefined}
            onFileDeleted={onFileDeleted}
            onFileRenamed={onFileRenamed}
            onLoadPage={onLoadPage}
            onOpenFile={onOpenFile}
            pages={pagesByRoot[activeRoot.key] ?? {}}
            root={activeRoot}
          />
        ) : (
          <div className="workspace-explorer-empty">
            <Files aria-hidden="true" size={22} />
            <p>{temporaryDraft ? "发送消息后创建任务文件夹" : "暂无可用文件目录"}</p>
          </div>
        )}
      </div>
    </DockedSidePanel>
  );
}
