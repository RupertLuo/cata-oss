// Boundary: Workbench Renderer group preferences; persists only local presentation state.

import { accountScopedStorageKey } from "../../../platform/account-scoped-storage";

export const GROUP_SETTINGS_V1_KEY = "catalyst.group-tree.settings.v1";
export const GROUP_SETTINGS_V2_KEY = "catalyst.group-tree.settings.v2";
export const GROUP_COLOR_SLOT_COUNT = 8;

export interface ProjectGroupPreferences {
  collapsedGroupIds: string[];
  colorSlotsByGroupId: Record<string, number>;
  groupOrder?: string[];
  threadOrderByGroupId?: Record<string, string[]>;
}

export interface ConversationGroupPreferencesV2 {
  projects: Record<string, ProjectGroupPreferences>;
}

export function stableColorSlot(groupId: string): number {
  let hash = 2166136261;
  for (const character of groupId) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % GROUP_COLOR_SLOT_COUNT;
}

export function allocateColorSlot(groupId: string, used: number[]): number {
  for (let slot = 0; slot < GROUP_COLOR_SLOT_COUNT; slot += 1) {
    if (!used.includes(slot)) return slot;
  }
  return stableColorSlot(groupId);
}

export function readGroupPreferences(
  accountId: string | null | undefined,
): ConversationGroupPreferencesV2 {
  const v2Key = accountScopedStorageKey(GROUP_SETTINGS_V2_KEY, accountId);
  const v1Key = accountScopedStorageKey(GROUP_SETTINGS_V1_KEY, accountId);
  if (!v2Key || !v1Key) return { projects: {} };
  const v2 = parseJson(localStorage.getItem(v2Key));
  const parsedV2 = parseV2(v2);
  if (parsedV2) return parsedV2;
  return importV1(parseJson(localStorage.getItem(v1Key)));
}

export function writeGroupPreferences(
  settings: ConversationGroupPreferencesV2,
  accountId: string | null | undefined,
): boolean {
  try {
    const storageKey = accountScopedStorageKey(GROUP_SETTINGS_V2_KEY, accountId);
    if (!storageKey) return false;
    localStorage.setItem(storageKey, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function parseV2(value: unknown): ConversationGroupPreferencesV2 | null {
  if (!isRecord(value) || !isRecord(value.projects)) return null;
  const projects: Record<string, ProjectGroupPreferences> = {};
  for (const [projectId, candidate] of Object.entries(value.projects)) {
    if (!isRecord(candidate)) continue;
    const collapsedGroupIds = Array.isArray(candidate.collapsedGroupIds)
      ? candidate.collapsedGroupIds.filter((id): id is string => typeof id === "string")
      : [];
    const colorSlotsByGroupId = isRecord(candidate.colorSlotsByGroupId)
      ? Object.fromEntries(Object.entries(candidate.colorSlotsByGroupId).filter(
        (entry): entry is [string, number] => isColorSlot(entry[1]),
      ))
      : {};
    const groupOrder = readStringArray(candidate.groupOrder);
    const threadOrderByGroupId = isRecord(candidate.threadOrderByGroupId)
      ? Object.fromEntries(
        Object.entries(candidate.threadOrderByGroupId)
          .map(([groupId, ids]) => [groupId, readStringArray(ids)] as const)
          .filter((entry): entry is [string, string[]] => entry[1] !== undefined),
      )
      : undefined;
    projects[projectId] = {
      collapsedGroupIds,
      colorSlotsByGroupId,
      ...(groupOrder ? { groupOrder } : {}),
      ...(threadOrderByGroupId ? { threadOrderByGroupId } : {}),
    };
  }
  return { projects };
}

function importV1(value: unknown): ConversationGroupPreferencesV2 {
  if (!isRecord(value)) return { projects: {} };
  const projects: Record<string, ProjectGroupPreferences> = {};
  for (const [projectId, collapsed] of Object.entries(value)) {
    if (!Array.isArray(collapsed) || !collapsed.every((id) => typeof id === "string")) continue;
    projects[projectId] = {
      collapsedGroupIds: collapsed,
      colorSlotsByGroupId: {},
    };
  }
  return { projects };
}

function isColorSlot(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) < GROUP_COLOR_SLOT_COUNT;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((id): id is string => typeof id === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
