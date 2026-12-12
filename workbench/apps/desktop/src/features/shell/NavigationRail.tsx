import { useCardConversationDrop } from "../card-conversation/CardConversationContext";
// Boundary: Workbench navigation frame; owns search, window tools, scrolling, and composition.

import {
  ChevronLeft,
  ChevronRight,
  PanelLeft,
  Search,
  SquarePen,
} from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import type {
  AccountSnapshot,
  AccountUsageResource,
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  TaskArchiveStrategy,
  TaskResource,
  ThreadDisplayMetadata,
  ThreadResource,
  ThreadStartOrigin,
} from "../../local-backend/contracts";
import type { DesktopUpdateState } from "../../state/desktop-update";
import { TooltipButton } from "../../ui/patterns/tooltip-button/TooltipButton";
import { RailBrand } from "../brand/RailBrand";
import {
  DEFAULT_NAVIGATION_RAIL_WIDTH,
  MAX_NAVIGATION_RAIL_WIDTH,
  MIN_NAVIGATION_RAIL_WIDTH,
} from "../workspace/navigation-rail-width";
import {
  NavigationRailAccountFooter,
} from "./NavigationRailAccountFooter";
import { NavigationRailPrimarySections } from "./NavigationRailPrimarySections";

export interface NavigationRailProps {
  account: AccountSnapshot;
  accountUsage?: AccountUsageResource | null;
  apiKeyMissing?: boolean;
  activeThreadId: string | null;
  archivedActive?: boolean;
  integrationsActive?: boolean;
  canBack?: boolean;
  canForward?: boolean;
  desktopUpdate?: DesktopUpdateState | null;
  desktopUpdateInstallDeferred?: boolean;
  onArchiveGroup?: (groupId: string, strategy: TaskArchiveStrategy) => unknown;
  onArchiveProject?: (projectId: string) => unknown;
  onArchiveThread?: (threadId: string) => unknown;
  onBack?: () => void;
  onCheckDesktopUpdate?: () => unknown;
  onCreateEmptyProject?: (name: string) => Promise<unknown> | unknown;
  onCreateGroup?: (
    projectId: string,
    parentGroupId: string | null,
    title: string,
  ) => Promise<TaskResource> | TaskResource;
  onDeleteThread(threadId: string): void;
  onForkThread?: (threadId: string) => unknown;
  onForward?: () => void;
  onLogout(): void;
  onMoveThread?: (threadId: string, target: PlacementTarget) => unknown;
  onNewThread(origin?: ThreadStartOrigin, placement?: PlacementTarget): void;
  onOpenArchived?: () => void;
  onOpenIntegrations?: () => void;
  onOpenMeetingMinutes?: () => void;
  onOpenPptPro?: () => void;
  onOpenProject?: () => void;
  onOpenProviderCredentials?: () => void;
  onOpenQuickStart?: () => void;
  onOpenResearchRepository?: () => void;
  onOpenSelectedChannel?: () => void;
  selectedChannelActive?: boolean;
  onOpenSettings?: () => void;
  onOpenLibrary?: () => void;
  libraryActive?: boolean;
  onOpenTodos?: () => void;
  onPrepareDesktopUpdateInstall?: () => unknown;
  onRefreshAccountUsage?: () => unknown;
  onRetryDesktopUpdateRecovery?: () => unknown;
  onRelinkProject?: (project: ProjectResource) => unknown;
  onRemoveProject?: (projectId: string) => unknown;
  onRenameGroup?: (groupId: string, title: string) => unknown;
  onRenameProject?: (projectId: string, name: string) => unknown;
  onRenameThread?: (threadId: string, name: string) => unknown;
  onResizePointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onRollbackLastTurn?: (threadId: string) => unknown;
  onSelectThread(threadId: string): void;
  onSetThreadPinned?: (threadId: string, pinned: boolean) => unknown;
  onShowProjectInFolder?: (project: ProjectResource) => unknown;
  onToggleCollapsed(): void;
  onUnarchiveThread?: (threadId: string) => unknown;
  placements: Record<string, PlacementResource>;
  projectOrder: string[];
  projects: Record<string, ProjectResource>;
  projectRootFailures?: Record<string, AppFailure>;
  projectRootStatus?: Record<string, "checking" | "available" | "unavailable">;
  protectedThreadIds?: ReadonlySet<string>;
  readOnly?: boolean;
  tasksByProject: Record<string, TaskResource[]>;
  threadMetadata?: Record<string, ThreadDisplayMetadata>;
  threadOrder: string[];
  threads: Record<string, ThreadResource>;
  todoCount?: number;
  todosActive?: boolean;
  unreadThreadIds?: ReadonlySet<string>;
  width?: number;
}

function NavigationRailView({
  account,
  accountUsage = null,
  apiKeyMissing = false,
  activeThreadId,
  archivedActive = false,
  integrationsActive = false,
  canBack = false,
  canForward = false,
  desktopUpdate,
  desktopUpdateInstallDeferred = false,
  onArchiveGroup,
  onArchiveProject,
  onArchiveThread,
  onBack,
  onCheckDesktopUpdate,
  onCreateEmptyProject,
  onCreateGroup,
  onDeleteThread,
  onForkThread,
  onForward,
  onLogout,
  onMoveThread,
  onNewThread,
  onOpenArchived,
  onOpenIntegrations,
  onOpenMeetingMinutes,
  onOpenPptPro,
  onOpenProject,
  onOpenProviderCredentials,
  onOpenQuickStart,
  onOpenResearchRepository,
  onOpenSelectedChannel,
  selectedChannelActive = false,
  onOpenSettings,
  onOpenLibrary,
  libraryActive,
  onOpenTodos,
  onPrepareDesktopUpdateInstall,
  onRefreshAccountUsage,
  onRetryDesktopUpdateRecovery,
  onRelinkProject,
  onRemoveProject,
  onRenameGroup,
  onRenameProject,
  onRenameThread,
  onResizePointerDown,
  onRollbackLastTurn,
  onSelectThread,
  onSetThreadPinned,
  onShowProjectInFolder,
  onToggleCollapsed,
  onUnarchiveThread,
  placements,
  projectOrder,
  projects,
  projectRootFailures,
  projectRootStatus,
  protectedThreadIds,
  readOnly = false,
  tasksByProject,
  threadMetadata,
  threadOrder,
  threads,
  todoCount = 0,
  todosActive = false,
  unreadThreadIds,
  width = DEFAULT_NAVIGATION_RAIL_WIDTH,
}: NavigationRailProps) {
  const cardDrop = useCardConversationDrop(null, readOnly);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const conversationScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = conversationScrollRef.current;
    if (!element) return undefined;
    const syncScrollEdges = () => {
      element.dataset.scrolledTop = String(element.scrollTop > 0);
    };
    syncScrollEdges();
    element.addEventListener("scroll", syncScrollEdges, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(syncScrollEdges);
    resizeObserver?.observe(element);
    return () => {
      element.removeEventListener("scroll", syncScrollEdges);
      resizeObserver?.disconnect();
    };
  }, []);
  const needle = query.trim().toLocaleLowerCase();
  const visibleThreads = useMemo(() => {
    return threadOrder.filter((id) => {
      const thread = threads[id];
      if (!thread) return false;
      if (!needle) return true;
      return `${thread.name ?? ""}\n${thread.preview}\n${thread.cwd}`
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [needle, threadOrder, threads]);

  return (
    <nav aria-label="主导航" className="navigation-rail">
      <div
        aria-label="调整侧栏宽度"
        aria-orientation="vertical"
        aria-valuemax={MAX_NAVIGATION_RAIL_WIDTH}
        aria-valuemin={MIN_NAVIGATION_RAIL_WIDTH}
        aria-valuenow={Math.round(width)}
        className="navigation-rail-resize-handle"
        onPointerDown={onResizePointerDown}
        role="separator"
      />
      <div className="rail-window-tools">
        <TooltipButton
          aria-label="收起侧栏"
          className="rail-icon-button"
          label="收起侧栏"
          onClick={onToggleCollapsed}
          placement="bottom"
          type="button"
        >
          <PanelLeft aria-hidden="true" size={16} />
        </TooltipButton>
        <TooltipButton
          aria-expanded={searchOpen}
          aria-label="搜索对话"
          className="rail-icon-button"
          label="搜索对话"
          onClick={() => setSearchOpen((open) => !open)}
          placement="bottom"
          type="button"
        >
          <Search aria-hidden="true" size={16} />
        </TooltipButton>
        <TooltipButton
          aria-label="后退"
          className="rail-icon-button"
          disabled={!canBack}
          label="后退"
          onClick={onBack}
          placement="bottom"
          type="button"
        >
          <ChevronLeft aria-hidden="true" size={16} />
        </TooltipButton>
        <TooltipButton
          aria-label="前进"
          className="rail-icon-button"
          disabled={!canForward}
          label="前进"
          onClick={onForward}
          placement="bottom"
          type="button"
        >
          <ChevronRight aria-hidden="true" size={16} />
        </TooltipButton>
      </div>

      <RailBrand />

      {searchOpen ? (
        <input
          aria-label="搜索对话"
          autoFocus
          className="rail-search"
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="搜索对话"
          type="search"
          value={query}
        />
      ) : null}

      <div className="rail-primary-actions">
        <button
          {...cardDrop}
          className="new-thread-button"
          disabled={readOnly}
          onClick={() => onNewThread({ type: "standard" })}
          type="button"
        >
          <SquarePen aria-hidden="true" size={16} />
          新建任务
        </button>
      </div>

      <div className="rail-conversation-scroll" ref={conversationScrollRef}>
        <NavigationRailPrimarySections
          accountId={account.accountId}
          activeThreadId={activeThreadId}
          onArchiveGroup={readOnly ? undefined : onArchiveGroup}
          onArchiveProject={readOnly ? undefined : onArchiveProject}
          onArchiveThread={readOnly ? undefined : onArchiveThread}
          onCreateEmptyProject={readOnly ? undefined : onCreateEmptyProject}
          onCreateGroup={readOnly ? undefined : onCreateGroup}
          onDeleteThread={onDeleteThread}
          onForkThread={readOnly ? undefined : onForkThread}
          onMoveThread={readOnly ? undefined : onMoveThread}
          onNewThread={onNewThread}
          onOpenMeetingMinutes={onOpenMeetingMinutes}
          onOpenPptPro={onOpenPptPro}
          onOpenProject={onOpenProject}
          onOpenQuickStart={onOpenQuickStart}
          onOpenIntegrations={onOpenIntegrations}
          integrationsActive={integrationsActive}
          onOpenResearchRepository={onOpenResearchRepository}
          onOpenSelectedChannel={onOpenSelectedChannel}
          selectedChannelActive={selectedChannelActive}
          onOpenLibrary={onOpenLibrary}
          libraryActive={libraryActive}
          onOpenTodos={onOpenTodos}
          onRelinkProject={readOnly ? undefined : onRelinkProject}
          onRemoveProject={readOnly ? undefined : onRemoveProject}
          onRenameGroup={readOnly ? undefined : onRenameGroup}
          onRenameProject={readOnly ? undefined : onRenameProject}
          onRenameThread={readOnly ? undefined : onRenameThread}
          onRollbackLastTurn={readOnly ? undefined : onRollbackLastTurn}
          onSelectThread={onSelectThread}
          onSetThreadPinned={readOnly ? undefined : onSetThreadPinned}
          onShowProjectInFolder={onShowProjectInFolder}
          onUnarchiveThread={readOnly ? undefined : onUnarchiveThread}
          placements={placements}
          projectOrder={projectOrder}
          projects={projects}
          projectRootFailures={projectRootFailures}
          projectRootStatus={projectRootStatus}
          protectedThreadIds={protectedThreadIds}
          readOnly={readOnly}
          searchActive={needle !== ""}
          tasksByProject={tasksByProject}
          threadMetadata={threadMetadata}
          threadOrder={visibleThreads}
          threads={threads}
          unreadThreadIds={unreadThreadIds}
          todoCount={todoCount}
          todosActive={todosActive}
        />
      </div>

      <NavigationRailAccountFooter
        account={account}
        accountUsage={accountUsage}
        apiKeyMissing={apiKeyMissing}
        archivedActive={archivedActive}
        desktopUpdate={desktopUpdate}
        desktopUpdateInstallDeferred={desktopUpdateInstallDeferred}
        onCheckDesktopUpdate={onCheckDesktopUpdate}
        onLogout={onLogout}
        onOpenArchived={onOpenArchived}
        onOpenProviderCredentials={onOpenProviderCredentials}
        onOpenSettings={onOpenSettings}
        onPrepareDesktopUpdateInstall={onPrepareDesktopUpdateInstall}
        onRefreshAccountUsage={onRefreshAccountUsage}
        onRetryDesktopUpdateRecovery={onRetryDesktopUpdateRecovery}
      />
    </nav>
  );
}

export const NavigationRail = memo(NavigationRailView);
