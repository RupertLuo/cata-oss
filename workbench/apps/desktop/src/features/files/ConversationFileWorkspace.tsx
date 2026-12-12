// Boundary: binds authorized conversation roots and cached file state to the explorer surface.

import { useCallback, useEffect, useMemo, useState } from "react";
import { onWindowActivityChanged, readWindowActivity } from "../../platform/window-activity";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

import type {
  FileEntryResource,
  FileRootDescriptor,
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  ThreadResource,
} from "../../local-backend/contracts";
import type { WorkspaceBinding } from "../workspace/binding";
import { FileSearchDialog } from "./FileSearchDialog";
import { deriveConversationFileRoots } from "./file-roots";
import {
  useWorkspaceExplorer,
  type WorkspaceExplorerController,
} from "./useWorkspaceExplorer";
import { WorkspaceExplorerPanel } from "./WorkspaceExplorerPanel";

export interface ConversationFileWorkspaceProps {
  refreshContext?: string;
  active: boolean;
  conversationId: string | null;
  onFileDeleted(rootKey: string, relativePath: string): void;
  onFileRenamed(rootKey: string, from: string, to: string): void;
  onOpenPreview(target: WorkspaceFilePreviewTarget): void;
  roots: FileRootDescriptor[];
  explorerController?: WorkspaceExplorerController;
  temporaryDraft?: boolean;
  workspace: Pick<WorkspaceBinding, "actions" | "state">;
}

export interface WorkspaceFilePreviewTarget {
  name: string;
  path: string;
  relativePath: string;
  root: FileRootDescriptor;
  rootKey: string;
}

export function useConversationFileWorkspace({
  conversationId,
  authorityKey,
  defaultExplorerOpen = true,
  draftPlacement,
  placement,
  projects,
  thread,
}: {
  conversationId: string | null;
  authorityKey?: string;
  defaultExplorerOpen?: boolean;
  draftPlacement: PlacementTarget | null;
  placement: PlacementResource | null;
  projects: Record<string, ProjectResource>;
  thread: ThreadResource | null;
}) {
  const rootThread = useMemo(
    () => thread
      ? { id: thread.id, cwd: thread.cwd, name: thread.name }
      : null,
    [thread?.cwd, thread?.id, thread?.name],
  );
  const roots = useMemo(() => deriveConversationFileRoots({
    draftPlacement,
    placement,
    projects,
    thread: rootThread,
  }), [draftPlacement, placement, projects, rootThread]);
  const explorer = useWorkspaceExplorer({
    conversationId,
    authorityKey,
    defaultOpen: defaultExplorerOpen,
    roots,
  });
  return useMemo(() => ({ explorer, roots }), [explorer, roots]);
}

export function ConversationFileWorkspace({
  refreshContext,
  active,
  conversationId,
  explorerController,
  onFileDeleted,
  onFileRenamed,
  onOpenPreview,
  roots,
  temporaryDraft = false,
  workspace,
}: ConversationFileWorkspaceProps) {
  const localExplorer = useWorkspaceExplorer({ conversationId, roots });
  const explorer = explorerController ?? localExplorer;
  const [searchOpen, setSearchOpen] = useState(false);
  const [windowActivity, setWindowActivity] = useState(() => ({
    focused: false, visible: false,
  }));
  const [returnVersion, setReturnVersion] = useState(0);
  const activeRoot = roots.find((root) => root.key === explorer.activeRootKey) ?? roots[0];

  useEffect(() => {
    if (!activeRoot) setSearchOpen(false);
  }, [activeRoot]);

  useEffect(() => {
    let disposed = false;
    let receivedEvent = false;
    let previous = { focused: false, visible: false };
    const accept = (next: typeof previous) => {
      if (disposed) return;
      if ((!previous.focused && next.focused) || (!previous.visible && next.visible)) {
        setReturnVersion((version) => version + 1);
      }
      previous = next;
      setWindowActivity(next);
    };
    const unsubscribe = onWindowActivityChanged((next) => {
      receivedEvent = true;
      accept(next);
    });
    const initial = readWindowActivity();
    if (!initial) accept({ focused: true, visible: true });
    void initial?.then((next) => {
      if (!receivedEvent) accept(next);
    }).catch((error) => recordBestEffortFailure("workspace.files.window-activity", error));
    return () => { disposed = true; unsubscribe?.(); };
  }, []);

  const openEntry = useCallback((root: FileRootDescriptor, entry: FileEntryResource) => {
    if (entry.kind !== "file") return;
    onOpenPreview({
      name: entry.name,
      path: joinDisplayPath(root.displayPath, entry.relativePath),
      relativePath: entry.relativePath,
      root,
      rootKey: root.key,
    });
  }, [onOpenPreview]);

  if (!explorer.open) return null;
  return (
    <>
      <WorkspaceExplorerPanel
        refreshContext={refreshContext}
        active={active && windowActivity.visible}
        activeRootKey={explorer.activeRootKey}
        invalidations={{}}
        refreshVersions={workspace.state.fileRefreshVersionsByRoot ?? {}}
        returnVersion={returnVersion}
        viewStates={explorer.viewStates}
        conversationId={conversationId}
        onRefreshDirectory={workspace.actions.refreshFiles}
        onClose={explorer.close}
        onFileDeleted={onFileDeleted}
        onFileRenamed={onFileRenamed}
        onLoadPage={workspace.actions.loadFiles}
        onOpenFile={openEntry}
        onOpenSearch={() => setSearchOpen(true)}
        onSelectRoot={explorer.selectRoot}
        pagesByRoot={workspace.state.filePagesByRoot}
        roots={roots}
        temporaryDraft={temporaryDraft}
      />
      {activeRoot ? (
        <FileSearchDialog
          onClose={() => setSearchOpen(false)}
          onSearch={workspace.actions.searchFiles}
          onSelect={(match) => {
            if (match.kind !== "file") return;
            onOpenPreview({
              name: match.name,
              path: joinDisplayPath(activeRoot.displayPath, match.relativePath),
              relativePath: match.relativePath,
              root: activeRoot,
              rootKey: activeRoot.key,
            });
          }}
          open={searchOpen}
          root={activeRoot}
        />
      ) : null}
    </>
  );
}

export function joinDisplayPath(root: string, relativePath: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${relativePath.replace(/^[\\/]+/, "")}`;
}

export function countConversationWorkspaceFiles(
  roots: FileRootDescriptor[],
  workspaceState: WorkspaceBinding["state"],
): number {
  const paths = new Set(roots.flatMap((root) => Object.values(
    workspaceState.filePagesByRoot[root.key] ?? {},
  ).flatMap((page) => page.entries
    .filter((entry) => entry.kind === "file")
    .map((entry) => `${root.key}\0${entry.relativePath}`))));
  return paths.size;
}
