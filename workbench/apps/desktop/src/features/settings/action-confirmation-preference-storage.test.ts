import { afterEach, describe, expect, it } from "vitest";

import {
  ACTION_CONFIRMATION_STORAGE_KEY,
  readActionConfirmationPreference,
  storeActionConfirmationPreference,
} from "./action-confirmation-preference-storage";

afterEach(() => {
  window.localStorage.clear();
});

describe("action confirmation preference storage", () => {
  it("defaults to enabled and only treats the exact persisted false value as disabled", () => {
    expect(readActionConfirmationPreference()).toBe(true);

    window.localStorage.setItem(ACTION_CONFIRMATION_STORAGE_KEY, "invalid");
    expect(readActionConfirmationPreference()).toBe(true);
    window.localStorage.setItem(ACTION_CONFIRMATION_STORAGE_KEY, "false");
    expect(readActionConfirmationPreference()).toBe(false);
  });

  it("persists the enabled state under the existing key", () => {
    storeActionConfirmationPreference(false);
    expect(window.localStorage.getItem(ACTION_CONFIRMATION_STORAGE_KEY)).toBe("false");
    storeActionConfirmationPreference(true);
    expect(window.localStorage.getItem(ACTION_CONFIRMATION_STORAGE_KEY)).toBe("true");
  });
});
