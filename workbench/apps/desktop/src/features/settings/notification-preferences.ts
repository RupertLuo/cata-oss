// Boundary: Workbench Renderer preference; persists only non-sensitive alert choices locally.
//
// These live in localStorage rather than the Local Backend settings resource because they describe how THIS
// desktop window should get your attention — a machine-local choice, like which speaker is plugged
// in. Nothing here needs to follow the account to another device.

import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const NOTIFICATION_PREFERENCES_STORAGE_KEY = "catalyst.notifications.v1";

/** When an alert sound is allowed to play. */
export type SoundTrigger = "off" | "unfocused" | "always";

export interface NotificationPreferences {
  /** Native system notification when a turn ends or an approval arrives, while the window is away. */
  systemAlerts: boolean;
  completionSound: SoundTrigger;
  /** An approval blocks the run until answered, so it defaults to the same "always" as completion. */
  approvalSound: SoundTrigger;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  approvalSound: "always",
  completionSound: "always",
  systemAlerts: true,
};

const TRIGGERS: readonly SoundTrigger[] = ["off", "unfocused", "always"];

function trigger(value: unknown, fallback: SoundTrigger): SoundTrigger {
  return TRIGGERS.includes(value as SoundTrigger) ? value as SoundTrigger : fallback;
}

export function readNotificationPreferences(): NotificationPreferences {
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_NOTIFICATION_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>;
    return {
      approvalSound: trigger(
        parsed.approvalSound,
        DEFAULT_NOTIFICATION_PREFERENCES.approvalSound,
      ),
      completionSound: trigger(
        parsed.completionSound,
        DEFAULT_NOTIFICATION_PREFERENCES.completionSound,
      ),
      systemAlerts: typeof parsed.systemAlerts === "boolean"
        ? parsed.systemAlerts
        : DEFAULT_NOTIFICATION_PREFERENCES.systemAlerts,
    };
  } catch (error) {
    // error-policy: best-effort notification preference restoration falls back without muting alerts
    recordBestEffortFailure("settings.notifications.read", error);
    return DEFAULT_NOTIFICATION_PREFERENCES;
  }
}

export function writeNotificationPreferences(preferences: NotificationPreferences): void {
  try {
    window.localStorage.setItem(
      NOTIFICATION_PREFERENCES_STORAGE_KEY,
      JSON.stringify(preferences),
    );
  } catch (error) {
    // error-policy: best-effort notification preference persistence cannot change the current setting
    recordBestEffortFailure("settings.notifications.write", error);
  }
}

/** Sound is the one alert still worth raising while you are watching the window. */
export function shouldPlaySound(
  setting: SoundTrigger,
  windowInForeground: boolean,
): boolean {
  if (setting === "off") return false;
  return setting === "always" || !windowInForeground;
}
