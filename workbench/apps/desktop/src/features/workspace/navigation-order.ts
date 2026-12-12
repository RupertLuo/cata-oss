// Boundary: Workbench Renderer navigation-order preferences; never changes Local Backend ownership or placement.

import type {
  ThreadDisplayMetadata,
  ThreadResource,
} from "../../local-backend/contracts";
import { accountScopedStorageKey } from "../../platform/account-scoped-storage";
import { latestThreadActivityAt } from "../common/thread-relative-time";

export const NAVIGATION_ORDER_SETTINGS_KEY = "catalyst.navigation-order.settings.v1";

/**
 * Default top-to-bottom order of the rail's primary sections.
 *
 * Also the canonical position for sections a user has never seen: `mergeSectionOrder` inserts an
 * unknown section next to its neighbour here rather than appending it, so shipping a new section
 * does not land it under `tasks` for everyone who already has a saved order.
 */
export const PRIMARY_NAVIGATION_SECTIONS = [
  "selectedChannel",
  "researchRepository",
  "meeting",
  "quickstart",
  "integrations",
  "pptPro",
  "library",
  "todos",
  "projects",
  "tasks",
] as const;

export type PrimaryNavigationSection = typeof PRIMARY_NAVIGATION_SECTIONS[number];

export interface NavigationOrderSettings {
  primarySectionOrder?: PrimaryNavigationSection[];
  projectOrder?: string[];
  threadOrderByScope?: Record<string, string[]>;
  researchReportOrder?: string[];
}

export interface MergeManualOrderOptions {
  /**
   * When true, IDs not present in `manualOrder` (newly discovered conversations)
   * are placed ahead of the manually ordered entries instead of appended after
   * them. This keeps brand-new / most-recently-active conversations predictably
   * at the top while preserving the user's manual order for existing entries.
   */
  newIdsToFront?: boolean;
  /**
   * Optional activity accessor. When provided, IDs are sorted by descending
   * activity (most recent first) with insertion order as a stable tiebreak.
   * Applied to the whole list when there is no manual order, and to the set of
   * newly discovered IDs when a manual order exists.
   */
  activity?: (id: string) => number;
}

export function mergeManualOrder(
  manualOrder: readonly string[] | undefined,
  currentIds: readonly string[],
  options: MergeManualOrderOptions = {},
): string[] {
  const { activity } = options;
  const sortByActivity = (ids: string[]): string[] => {
    if (!activity) return ids;
    return ids
      .map((id, index) => ({ id, index }))
      .sort((left, right) =>
        (activity(right.id) - activity(left.id)) || (left.index - right.index))
      .map((entry) => entry.id);
  };
  if (!manualOrder) return sortByActivity([...currentIds]);
  const current = new Set(currentIds);
  const seen = new Set<string>();
  const ordered = manualOrder.filter((id) => {
    if (!current.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const newIds: string[] = [];
  for (const id of currentIds) {
    if (seen.has(id)) continue;
    newIds.push(id);
    seen.add(id);
  }
  const sortedNewIds = sortByActivity(newIds);
  return options.newIdsToFront
    ? [...sortedNewIds, ...ordered]
    : [...ordered, ...sortedNewIds];
}

/**
 * Merge a saved section order with the canonical one, placing sections the save predates at their
 * canonical position instead of at the end.
 *
 * `mergeManualOrder` appends unknown IDs, which is right for conversations (new threads are new) but
 * wrong for sections: a section added in a later release would drop to the bottom of the rail for
 * every existing user, below `projects` and `tasks`, and only look correct on a fresh profile.
 */
export function mergeSectionOrder(
  manualOrder: readonly string[] | undefined,
  canonical: readonly string[],
): string[] {
  const known = new Set(canonical);
  const placed = new Set<string>();
  const ordered: string[] = [];
  for (const id of manualOrder ?? []) {
    if (!known.has(id) || placed.has(id)) continue;
    placed.add(id);
    ordered.push(id);
  }
  for (const [index, id] of canonical.entries()) {
    if (placed.has(id)) continue;
    // Anchor to the nearest canonical predecessor that is already placed; falling back to the
    // front keeps a new leading section leading.
    let at = 0;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const anchor = canonical[cursor];
      if (anchor !== undefined && placed.has(anchor)) {
        at = ordered.indexOf(anchor) + 1;
        break;
      }
    }
    ordered.splice(at, 0, id);
    placed.add(id);
  }
  return ordered;
}

export function moveIdBefore(
  currentIds: readonly string[],
  movedId: string,
  targetId: string,
): string[] {
  if (movedId === targetId || !currentIds.includes(movedId) || !currentIds.includes(targetId)) {
    return [...currentIds];
  }
  const next = currentIds.filter((id) => id !== movedId);
  next.splice(next.indexOf(targetId), 0, movedId);
  return next;
}

export function orderProjectConversationIds(
  currentIds: readonly string[],
  threads: Record<string, ThreadResource>,
  manualOrder?: readonly string[],
  metadata: Record<string, ThreadDisplayMetadata> = {},
): string[] {
  const baseOrder = mergeManualOrder(manualOrder, currentIds, {
    newIdsToFront: true,
    activity: (threadId) => threadActivity(threads[threadId]),
  });
  return [
    ...baseOrder.filter((threadId) => metadata[threadId]?.pinned === true),
    ...baseOrder.filter((threadId) => metadata[threadId]?.pinned !== true),
  ];
}

export function threadActivity(thread: ThreadResource | undefined): number {
  return thread ? latestThreadActivityAt(thread) ?? 0 : 0;
}

export function readNavigationOrderSettings(
  accountId: string | null | undefined,
): NavigationOrderSettings {
  try {
    const storageKey = accountScopedStorageKey(NAVIGATION_ORDER_SETTINGS_KEY, accountId);
    return storageKey ? parseNavigationOrderSettings(localStorage.getItem(storageKey)) : {};
  } catch {
    return {};
  }
}

export function writeNavigationOrderSettings(
  settings: NavigationOrderSettings,
  accountId: string | null | undefined,
): boolean {
  try {
    const storageKey = accountScopedStorageKey(NAVIGATION_ORDER_SETTINGS_KEY, accountId);
    if (!storageKey) return false;
    localStorage.setItem(storageKey, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

function parseNavigationOrderSettings(serialized: string | null): NavigationOrderSettings {
  if (!serialized) return {};
  let value: unknown;
  try {
    value = JSON.parse(serialized) as unknown;
  } catch {
    return {};
  }
  if (!isRecord(value)) return {};
  const primarySectionOrder = stringArray(value.primarySectionOrder)?.filter(
    (id): id is PrimaryNavigationSection =>
      PRIMARY_NAVIGATION_SECTIONS.includes(id as PrimaryNavigationSection),
  );
  const projectOrder = stringArray(value.projectOrder);
  const researchReportOrder = stringArray(value.researchReportOrder);
  const threadOrderByScope = isRecord(value.threadOrderByScope)
    ? Object.fromEntries(Object.entries(value.threadOrderByScope).flatMap(([scope, order]) => {
      const parsed = stringArray(order);
      return parsed ? [[scope, parsed]] : [];
    }))
    : undefined;
  return {
    ...(primarySectionOrder ? { primarySectionOrder } : {}),
    ...(projectOrder ? { projectOrder } : {}),
    ...(researchReportOrder ? { researchReportOrder } : {}),
    ...(threadOrderByScope ? { threadOrderByScope } : {}),
  };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
