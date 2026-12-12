import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_PREFERENCES_STORAGE_KEY,
  readNotificationPreferences,
  shouldPlaySound,
  writeNotificationPreferences,
} from "./notification-preferences";

afterEach(() => window.localStorage.clear());

describe("notification preferences", () => {
  it("defaults to every alert on, with both sounds always audible", () => {
    expect(readNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.completionSound).toBe("always");
    expect(DEFAULT_NOTIFICATION_PREFERENCES.approvalSound).toBe("always");
  });

  it("round-trips a stored choice", () => {
    const chosen = {
      approvalSound: "always" as const,
      completionSound: "unfocused" as const,
      systemAlerts: false,
    };
    writeNotificationPreferences(chosen);
    expect(readNotificationPreferences()).toEqual(chosen);
  });

  it("falls back to the defaults rather than muting the app on bad stored data", () => {
    window.localStorage.setItem(NOTIFICATION_PREFERENCES_STORAGE_KEY, "{not json");
    expect(readNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

    window.localStorage.setItem(
      NOTIFICATION_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ approvalSound: 7, completionSound: "sometimes", systemAlerts: "yes" }),
    );
    expect(readNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("fills in a sound added after the preference was first written", () => {
    // An install that saved preferences before the approval sound existed must not read as "off".
    window.localStorage.setItem(
      NOTIFICATION_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ completionSound: "unfocused", systemAlerts: true }),
    );
    expect(readNotificationPreferences().approvalSound).toBe("always");
  });

  it("keeps sound audible in the foreground unless the user narrowed it", () => {
    // This is the whole point of sound over a system notification: it still reaches you while you
    // sit in front of the window waiting for a long run.
    expect(shouldPlaySound("always", true)).toBe(true);
    expect(shouldPlaySound("always", false)).toBe(true);
    expect(shouldPlaySound("unfocused", true)).toBe(false);
    expect(shouldPlaySound("unfocused", false)).toBe(true);
    expect(shouldPlaySound("off", false)).toBe(false);
  });
});
