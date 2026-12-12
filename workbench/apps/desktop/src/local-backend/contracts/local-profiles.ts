/** Contracts for local profile discovery and selection (`GET /v1/system/local-profiles`). */

export type LocalProfileSelectionMode = "auto" | "manual";

export interface LocalProfileEntry {
  accountId: string;
  threadCount: number;
  projectCount: number;
  artifactCount: number;
  meetingCount: number;
  todoCount: number;
  isCurrent: boolean;
  isDefaultLocal: boolean;
  isLegacyOwner: boolean;
  isLastActive: boolean;
  latestActivityAtMs?: number;
}

export interface LocalProfilesSnapshot {
  activeAccountId: string;
  configuredAccountId: string | null;
  effectiveNextAccountId: string;
  selectionMode: LocalProfileSelectionMode;
  restartRequired: boolean;
  profiles: LocalProfileEntry[];
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function decodeLocalProfileEntry(raw: unknown): LocalProfileEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.accountId !== "string" || !obj.accountId.trim()) return null;
  return {
    accountId: obj.accountId,
    threadCount: asNonNegativeInt(obj.threadCount),
    projectCount: asNonNegativeInt(obj.projectCount),
    artifactCount: asNonNegativeInt(obj.artifactCount),
    meetingCount: asNonNegativeInt(obj.meetingCount),
    todoCount: asNonNegativeInt(obj.todoCount),
    isCurrent: obj.isCurrent === true,
    isDefaultLocal: obj.isDefaultLocal === true,
    isLegacyOwner: obj.isLegacyOwner === true,
    isLastActive: obj.isLastActive === true,
    latestActivityAtMs:
      typeof obj.latestActivityAtMs === "number" && Number.isFinite(obj.latestActivityAtMs)
        ? obj.latestActivityAtMs
        : undefined,
  };
}

export function decodeLocalProfilesSnapshot(raw: unknown): LocalProfilesSnapshot {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const profiles = Array.isArray(obj.profiles)
    ? obj.profiles
        .map(decodeLocalProfileEntry)
        .filter((entry): entry is LocalProfileEntry => entry !== null)
    : [];
  const activeAccountId =
    typeof obj.activeAccountId === "string" && obj.activeAccountId.trim()
      ? obj.activeAccountId
      : "local";
  const configuredAccountId =
    typeof obj.configuredAccountId === "string" && obj.configuredAccountId.trim()
      ? obj.configuredAccountId
      : null;
  const effectiveNextAccountId =
    typeof obj.effectiveNextAccountId === "string" && obj.effectiveNextAccountId.trim()
      ? obj.effectiveNextAccountId
      : configuredAccountId ?? activeAccountId;
  const selectionMode: LocalProfileSelectionMode =
    obj.selectionMode === "manual" ? "manual" : "auto";
  return {
    activeAccountId,
    configuredAccountId,
    effectiveNextAccountId,
    selectionMode,
    restartRequired: obj.restartRequired === true,
    profiles,
  };
}
