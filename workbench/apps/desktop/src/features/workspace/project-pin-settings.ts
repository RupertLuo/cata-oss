import { accountScopedStorageKey } from "../../platform/account-scoped-storage";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const PROJECT_PIN_SETTINGS_KEY = "catalyst.project-pins.v1";

export function readPinnedProjectIds(accountId: string | null | undefined): Set<string> {
  try {
    const storageKey = accountScopedStorageKey(PROJECT_PIN_SETTINGS_KEY, accountId);
    if (!storageKey) return new Set();
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return new Set(
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch (error) {
    // error-policy: best-effort project pin restoration cannot change the current project order
    recordBestEffortFailure("workspace.project-pins.read", error);
    return new Set();
  }
}

export function writePinnedProjectIds(
  ids: ReadonlySet<string>,
  accountId: string | null | undefined,
): void {
  try {
    const storageKey = accountScopedStorageKey(PROJECT_PIN_SETTINGS_KEY, accountId);
    if (!storageKey) return;
    localStorage.setItem(storageKey, JSON.stringify([...ids].sort()));
  } catch (error) {
    // error-policy: best-effort project pin persistence cannot change the current project order
    recordBestEffortFailure("workspace.project-pins.write", error);
  }
}
