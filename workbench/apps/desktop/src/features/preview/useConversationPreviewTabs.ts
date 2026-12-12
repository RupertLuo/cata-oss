// Boundary: conversation-scoped multi-preview tab state; does not own auxiliary-panel mode.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  fileNameFromPath,
  type FilePreviewTarget,
  previewTargetKey,
} from "./preview-format";

export interface PreviewTabState {
  key: string;
  target: FilePreviewTarget;
  scrollTop: number;
}

interface PreviewSession {
  activeKey: string | null;
  tabs: PreviewTabState[];
}

export interface ConversationPreviewTabsController {
  activate(key: string): void;
  activeKey: string | null;
  activeTab: PreviewTabState | null;
  close(key: string): void;
  closeAll(): void;
  closeOthers(key: string): void;
  open(target: FilePreviewTarget): void;
  removeWorkspaceFile(rootKey: string, relativePath: string): void;
  renameWorkspaceFile(rootKey: string, from: string, to: string): void;
  setScrollTop(key: string, scrollTop: number): void;
  tabs: PreviewTabState[];
}

export function useConversationPreviewTabs(
  conversationId: string | null,
): ConversationPreviewTabsController {
  const [session, setSession] = useState<PreviewSession>(emptySession);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sessions = useRef(new Map<string, PreviewSession>());
  const previousConversation = useRef(conversationId);

  useEffect(() => {
    const previousId = previousConversation.current;
    if (previousId === conversationId) return;
    if (previousId) sessions.current.set(previousId, sessionRef.current);
    const restored = conversationId
      ? cloneSession(sessions.current.get(conversationId) ?? emptySession())
      : emptySession();
    sessionRef.current = restored;
    setSession(restored);
    previousConversation.current = conversationId;
  }, [conversationId]);

  const update = useCallback((change: (current: PreviewSession) => PreviewSession) => {
    setSession((current) => {
      const next = change(current);
      sessionRef.current = next;
      return next;
    });
  }, []);

  const open = useCallback((target: FilePreviewTarget) => {
    update((current) => {
      const key = previewTargetKey(target);
      const existing = current.tabs.findIndex((tab) => tab.key === key || previewTargetKey(tab.target) === key
        || (tab.target.evidence && target.evidence && tab.target.path === target.path));
      if (existing >= 0) {
        const nextTarget = target.evidence
          ? { ...target, locationRevision: (current.tabs[existing].target.locationRevision ?? 0) + 1 }
          : target;
        const tabs = current.tabs.map((tab, index) =>
          index === existing ? { ...tab, target: tab.target.evidence && nextTarget.evidence && tab.target.evidence.digest === nextTarget.evidence.digest
            ? { ...nextTarget, path: tab.target.path } : nextTarget } : tab);
        return { activeKey: current.tabs[existing].key, tabs };
      }
      return {
        activeKey: key,
        tabs: [...current.tabs, { key, target, scrollTop: 0 }],
      };
    });
  }, [update]);

  const activate = useCallback((key: string) => {
    update((current) => current.tabs.some((tab) => tab.key === key)
      ? { ...current, activeKey: key }
      : current);
  }, [update]);

  const close = useCallback((key: string) => {
    update((current) => closeTab(current, key));
  }, [update]);

  const closeOthers = useCallback((key: string) => {
    update((current) => {
      const tab = current.tabs.find((candidate) => candidate.key === key);
      return tab ? { activeKey: key, tabs: [tab] } : current;
    });
  }, [update]);

  const closeAll = useCallback(() => update(emptySession), [update]);

  const setScrollTop = useCallback((key: string, scrollTop: number) => {
    update((current) => ({
      ...current,
      tabs: current.tabs.map((tab) => tab.key === key
        ? { ...tab, scrollTop: Math.max(0, scrollTop) }
        : tab),
    }));
  }, [update]);

  const renameWorkspaceFile = useCallback((
    rootKey: string,
    from: string,
    to: string,
  ) => {
    update((current) => renameWorkspaceTarget(current, rootKey, from, to));
  }, [update]);

  const removeWorkspaceFile = useCallback((
    rootKey: string,
    relativePath: string,
  ) => {
    update((current) => removeWorkspaceTarget(current, rootKey, relativePath));
  }, [update]);

  const activeTab = useMemo(() =>
    session.tabs.find((tab) => tab.key === session.activeKey) ?? null,
  [session.activeKey, session.tabs]);

  return {
    activate,
    activeKey: session.activeKey,
    activeTab,
    close,
    closeAll,
    closeOthers,
    open,
    removeWorkspaceFile,
    renameWorkspaceFile,
    setScrollTop,
    tabs: session.tabs,
  };
}

function emptySession(): PreviewSession {
  return { activeKey: null, tabs: [] };
}

function cloneSession(session: PreviewSession): PreviewSession {
  return { ...session, tabs: session.tabs.map((tab) => ({ ...tab })) };
}

function closeTab(session: PreviewSession, key: string): PreviewSession {
  const index = session.tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return session;
  const tabs = session.tabs.filter((tab) => tab.key !== key);
  if (session.activeKey !== key) return { ...session, tabs };
  return {
    activeKey: tabs[index - 1]?.key ?? tabs[index]?.key ?? null,
    tabs,
  };
}

function renameWorkspaceTarget(
  session: PreviewSession,
  rootKey: string,
  from: string,
  to: string,
): PreviewSession {
  let activeKey = session.activeKey;
  const tabs = session.tabs.map((tab) => {
    if (tab.target.rootKey !== rootKey) return tab;
    const moved = movedRelativePath(tab.target.relativePath, from, to);
    if (moved === null) return tab;
    const target = retargetWorkspaceFile(tab.target, moved);
    const key = previewTargetKey(target);
    if (activeKey === tab.key) activeKey = key;
    return { ...tab, key, target };
  });
  const unique = tabs.filter((tab, index) =>
    tabs.findIndex((candidate) => candidate.key === tab.key) === index);
  return { activeKey, tabs: unique };
}

function removeWorkspaceTarget(
  session: PreviewSession,
  rootKey: string,
  relativePath: string,
): PreviewSession {
  const removed = session.tabs.filter((tab) =>
    tab.target.rootKey === rootKey
    && isWithinWorkspaceEntry(tab.target.relativePath, relativePath));
  if (removed.length === 0) return session;
  let next = session;
  for (const tab of removed) next = closeTab(next, tab.key);
  return next;
}

/** Renaming or trashing a directory moves every workspace entry beneath it. */
function isWithinWorkspaceEntry(
  relativePath: string | undefined,
  entry: string,
): boolean {
  return relativePath === entry || Boolean(relativePath?.startsWith(`${entry}/`));
}

function movedRelativePath(
  relativePath: string | undefined,
  from: string,
  to: string,
): string | null {
  if (!isWithinWorkspaceEntry(relativePath, from)) return null;
  return `${to}${relativePath?.slice(from.length) ?? ""}`;
}

function retargetWorkspaceFile(
  target: FilePreviewTarget,
  relativePath: string,
): FilePreviewTarget {
  const path = target.root
    ? `${target.root.displayPath.replace(/[\\/]+$/, "")}/${relativePath}`
    : target.path;
  return {
    ...target,
    name: fileNameFromPath(relativePath),
    path,
    relativePath,
  };
}
