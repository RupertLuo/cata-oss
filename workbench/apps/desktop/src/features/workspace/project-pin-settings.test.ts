import { beforeEach, describe, expect, it } from "vitest";

import {
  PROJECT_PIN_SETTINGS_KEY,
  readPinnedProjectIds,
  writePinnedProjectIds,
} from "./project-pin-settings";

describe("project pin settings", () => {
  beforeEach(() => localStorage.clear());

  it("keeps project ids private to the owning product account", () => {
    localStorage.setItem(PROJECT_PIN_SETTINGS_KEY, JSON.stringify(["legacy-project"]));
    writePinnedProjectIds(new Set(["project-a"]), "account-a");

    expect(readPinnedProjectIds("account-b")).toEqual(new Set());
    expect(readPinnedProjectIds("account-a")).toEqual(new Set(["project-a"]));
  });

  it("fails closed without an account owner", () => {
    writePinnedProjectIds(new Set(["project-a"]), undefined);

    expect(readPinnedProjectIds(undefined)).toEqual(new Set());
    expect(localStorage.length).toBe(0);
  });
});
