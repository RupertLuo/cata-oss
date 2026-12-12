import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const ACTION_CONFIRMATION_STORAGE_KEY = "catalyst.action-confirmation.enabled";

export function readActionConfirmationPreference(): boolean {
  try {
    return window.localStorage.getItem(ACTION_CONFIRMATION_STORAGE_KEY) !== "false";
  } catch (error) {
    // error-policy: best-effort confirmation preference restoration cannot change the default choice
    recordBestEffortFailure("settings.action-confirmation.read", error);
    return true;
  }
}

export function storeActionConfirmationPreference(enabled: boolean): void {
  try {
    window.localStorage.setItem(ACTION_CONFIRMATION_STORAGE_KEY, String(enabled));
  } catch (error) {
    // error-policy: best-effort confirmation preference persistence cannot change the current choice
    recordBestEffortFailure("settings.action-confirmation.write", error);
  }
}
