// Boundary: conversation-local visibility and root selection for the independent explorer.

import { useCallback, useRef, useState } from "react";

import type { FileRootDescriptor } from "../../local-backend/contracts";

import type { FileTreeViewState } from "./useFileTree";

type ExplorerMemory = {
  viewStates: Map<string, FileTreeViewState>;
  activeRootKey: string | null;
  open: boolean;
  openWasExplicit: boolean;
  primaryRootKey: string | null;
};

export interface WorkspaceExplorerController {
  viewStates: Map<string, FileTreeViewState>;
  activeRootKey: string | null;
  close(): void;
  open: boolean;
  openPanel(): void;
  selectRoot(rootKey: string): void;
  toggle(): void;
}

const DRAFT_CONVERSATION = "\0draft-conversation";

export function useWorkspaceExplorer({
  conversationId,
  authorityKey = "",
  defaultOpen = true,
  roots,
}: {
  conversationId: string | null;
  authorityKey?: string;
  defaultOpen?: boolean;
  roots: FileRootDescriptor[];
}): WorkspaceExplorerController {
  const [, render] = useState(0);
  const memories = useRef(new Map<string, ExplorerMemory>());
  const previousAuthority = useRef(authorityKey);
  if (previousAuthority.current !== authorityKey) {
    memories.current.clear();
    previousAuthority.current = authorityKey;
  }
  const memoryKey = conversationId ?? DRAFT_CONVERSATION;
  let memory = memories.current.get(memoryKey);
  if (!memory) {
    memory = {
      viewStates: new Map(),
      activeRootKey: roots[0]?.key ?? null,
      open: defaultOpen && roots.length > 0,
      openWasExplicit: !defaultOpen,
      primaryRootKey: roots[0]?.key ?? null,
    };
    memories.current.set(memoryKey, memory);
  }

  const primaryRootKey = roots[0]?.key ?? null;
  if (primaryRootKey && memory.primaryRootKey !== primaryRootKey) {
    memory.primaryRootKey = primaryRootKey;
    memory.activeRootKey = primaryRootKey;
  }

  const availableKeys = new Set(roots.map((root) => root.key));
  if (roots.length > 0 && (!memory.activeRootKey || !availableKeys.has(memory.activeRootKey))) {
    memory.activeRootKey = roots[0]?.key ?? null;
  }
  if (!memory.openWasExplicit && roots.length > 0) memory.open = true;

  const update = useCallback((change: (current: ExplorerMemory) => void) => {
    const current = memories.current.get(memoryKey);
    if (!current) return;
    change(current);
    render((revision) => revision + 1);
  }, [memoryKey]);

  const close = useCallback(() => update((current) => {
    current.open = false;
    current.openWasExplicit = true;
  }), [update]);
  const openPanel = useCallback(() => update((current) => {
    current.open = true;
    current.openWasExplicit = true;
  }), [update]);
  const toggle = useCallback(() => update((current) => {
    current.open = !current.open;
    current.openWasExplicit = true;
  }), [update]);
  const selectRoot = useCallback((rootKey: string) => {
    if (!roots.some((root) => root.key === rootKey)) return;
    update((current) => {
      current.activeRootKey = rootKey;
    });
  }, [roots, update]);

  return {
    viewStates: memory.viewStates,
    activeRootKey: memory.activeRootKey,
    close,
    open: memory.open,
    openPanel,
    selectRoot,
    toggle,
  };
}
