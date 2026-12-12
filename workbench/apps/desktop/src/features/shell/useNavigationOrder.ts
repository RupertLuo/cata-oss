// Boundary: navigation-order controller; persists local rail order without owning navigation data.

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import type {
  ThreadDisplayMetadata,
  ThreadResource,
} from "../../local-backend/contracts";
import type {
  ConversationHistoryProjection,
  ConversationNavigationProjection,
} from "../workspace/conversation-navigation";
import {
  PRIMARY_NAVIGATION_SECTIONS,
  mergeManualOrder,
  mergeSectionOrder,
  moveIdBefore,
  readNavigationOrderSettings,
  threadActivity,
  writeNavigationOrderSettings,
  type NavigationOrderSettings,
  type PrimaryNavigationSection,
} from "../workspace/navigation-order";

export type ReorderableNavigationScope = "quickstart" | "meeting" | "tasks";

export function useNavigationOrder(
  navigation: ConversationNavigationProjection,
  threads: Record<string, ThreadResource>,
  threadMetadata: Record<string, ThreadDisplayMetadata> = {},
  accountId?: string,
) {
  const [settings, setSettings] = useState(() => readNavigationOrderSettings(accountId));
  useEffect(() => {
    setSettings(readNavigationOrderSettings(accountId));
  }, [accountId]);
  const update = useCallback((
    recipe: (current: NavigationOrderSettings) => NavigationOrderSettings,
  ) => {
    setSettings((current) => {
      const next = recipe(current);
      writeNavigationOrderSettings(next, accountId);
      return next;
    });
  }, [accountId]);
  const orderedNavigation = useMemo(() => {
    const activity = (threadId: string) => threadActivity(threads[threadId]);
    return {
      quickstart: historyWithManualOrder(
        navigation.quickstart.all,
        settings.threadOrderByScope?.quickstart,
        activity,
        threadMetadata,
      ),
      meeting: historyWithManualOrder(
        navigation.meeting.all,
        settings.threadOrderByScope?.meeting,
        activity,
        threadMetadata,
      ),
      tasks: historyWithManualOrder(
        navigation.tasks.all,
        settings.threadOrderByScope?.tasks,
        activity,
        threadMetadata,
      ),
      pptPro: navigation.pptPro,
    };
  }, [navigation, settings.threadOrderByScope, threadMetadata, threads]);
  const primarySectionOrder = useMemo(
    () => mergeSectionOrder(
      settings.primarySectionOrder,
      PRIMARY_NAVIGATION_SECTIONS,
    ) as PrimaryNavigationSection[],
    [settings.primarySectionOrder],
  );
  const reorderPrimarySection = useCallback((
    sourceId: string,
    targetId: string,
  ) => {
    const next = moveIdBefore(
      primarySectionOrder,
      sourceId,
      targetId,
    ) as PrimaryNavigationSection[];
    update((current) => ({ ...current, primarySectionOrder: next }));
  }, [primarySectionOrder, update]);
  const reorderScopedThread = useCallback((
    scope: ReorderableNavigationScope,
    currentIds: string[],
    sourceId: string,
    targetId: string,
  ): boolean => {
    if (!currentIds.includes(sourceId) || !currentIds.includes(targetId)) return false;
    const next = moveIdBefore(currentIds, sourceId, targetId);
    update((current) => ({
      ...current,
      threadOrderByScope: {
        ...current.threadOrderByScope,
        [scope]: next,
      },
    }));
    return true;
  }, [update]);
  const setProjectOrder = useCallback((projectOrder: string[]) => {
    update((current) => ({ ...current, projectOrder }));
  }, [update]);

  return {
    orderedNavigation,
    primarySectionOrder,
    reorderPrimarySection,
    reorderScopedThread,
    setProjectOrder,
    settings,
    update,
  };
}

function historyWithManualOrder(
  currentIds: string[],
  manualOrder?: string[],
  activity?: (id: string) => number,
  metadata: Record<string, ThreadDisplayMetadata> = {},
): ConversationHistoryProjection {
  const baseOrder = mergeManualOrder(
    manualOrder,
    currentIds,
    activity ? { newIdsToFront: true, activity } : {},
  );
  const all = [
    ...baseOrder.filter((threadId) => metadata[threadId]?.pinned === true),
    ...baseOrder.filter((threadId) => metadata[threadId]?.pinned !== true),
  ];
  return {
    all,
    collapsed: all.slice(0, 5),
    remaining: Math.max(0, all.length - 5),
  };
}
