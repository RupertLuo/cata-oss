import { accountScopedStorageKey } from "../../platform/account-scoped-storage";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const PROJECT_COLLAPSE_SETTINGS_KEY =
  "catalyst.project-navigation.settings.v1";

export type ProjectCollapseSettings = {
  treeExpanded: boolean;
  unassignedExpanded: boolean;
  collapsedProjectIds: Set<string>;
};

const DEFAULTS: ProjectCollapseSettings = {
  treeExpanded: true,
  unassignedExpanded: true,
  collapsedProjectIds: new Set(),
};

const validProjectId = (value: unknown): value is string =>
  typeof value === "string"
  && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

export function readProjectCollapseSettings(
  accountId: string | null | undefined,
): ProjectCollapseSettings {
  try {
    const storageKey = accountScopedStorageKey(PROJECT_COLLAPSE_SETTINGS_KEY, accountId);
    if (!storageKey) return cloneDefaults();
    const value: unknown = JSON.parse(
      localStorage.getItem(storageKey) ?? "{}",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return cloneDefaults();
    }
    const record = value as Record<string, unknown>;
    if (
      record.treeExpanded !== undefined
      && typeof record.treeExpanded !== "boolean"
    ) {
      return cloneDefaults();
    }
    if (
      record.unassignedExpanded !== undefined
      && typeof record.unassignedExpanded !== "boolean"
    ) {
      return cloneDefaults();
    }
    if (
      record.collapsedProjectIds !== undefined
      && (
        !Array.isArray(record.collapsedProjectIds)
        || record.collapsedProjectIds.some((id) => !validProjectId(id))
      )
    ) {
      return cloneDefaults();
    }
    return {
      treeExpanded: record.treeExpanded ?? true,
      unassignedExpanded: record.unassignedExpanded ?? true,
      collapsedProjectIds: new Set(
        (record.collapsedProjectIds ?? []) as string[],
      ),
    };
  } catch (error) {
    // error-policy: best-effort project collapse restoration cannot change the current navigation state
    recordBestEffortFailure("workspace.project-collapse.read", error);
    return cloneDefaults();
  }
}

export function writeProjectCollapseSettings(
  settings: ProjectCollapseSettings,
  accountId: string | null | undefined,
): void {
  try {
    const storageKey = accountScopedStorageKey(PROJECT_COLLAPSE_SETTINGS_KEY, accountId);
    if (!storageKey) return;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        treeExpanded: settings.treeExpanded,
        unassignedExpanded: settings.unassignedExpanded,
        collapsedProjectIds: [...settings.collapsedProjectIds]
          .filter(validProjectId)
          .sort(),
      }),
    );
  } catch (error) {
    // error-policy: best-effort project collapse persistence cannot change the current navigation state
    recordBestEffortFailure("workspace.project-collapse.write", error);
  }
}

function cloneDefaults(): ProjectCollapseSettings {
  return { ...DEFAULTS, collapsedProjectIds: new Set() };
}
