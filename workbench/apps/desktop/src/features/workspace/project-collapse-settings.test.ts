import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  PROJECT_COLLAPSE_SETTINGS_KEY,
  readProjectCollapseSettings,
  writeProjectCollapseSettings,
} from "./project-collapse-settings";

const ACCOUNT_ID = "account-a";
const STORAGE_KEY = `${PROJECT_COLLAPSE_SETTINGS_KEY}.account.${ACCOUNT_ID}`;

describe("project collapse settings", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("defaults every level to expanded", () => {
    expect(readProjectCollapseSettings(ACCOUNT_ID)).toEqual({
      treeExpanded: true,
      unassignedExpanded: true,
      collapsedProjectIds: new Set(),
    });
  });

  it("persists only booleans and stable project ids", () => {
    writeProjectCollapseSettings({
      treeExpanded: false,
      unassignedExpanded: false,
      collapsedProjectIds: new Set(["project-2", "project-1"]),
    }, ACCOUNT_ID);

    expect(localStorage.getItem(STORAGE_KEY)).toBe(
      '{"treeExpanded":false,"unassignedExpanded":false,"collapsedProjectIds":["project-1","project-2"]}',
    );
  });

  it("filters invalid project ids without dropping valid ids on write", () => {
    writeProjectCollapseSettings({
      treeExpanded: true,
      unassignedExpanded: true,
      collapsedProjectIds: new Set(["project-2", "../bad", "project-1", "bad/id"]),
    }, ACCOUNT_ID);

    expect(localStorage.getItem(STORAGE_KEY)).toBe(
      '{"treeExpanded":true,"unassignedExpanded":true,"collapsedProjectIds":["project-1","project-2"]}',
    );
  });

  it.each([
    "null",
    "[]",
    "{",
    '{"treeExpanded":"no"}',
    '{"collapsedProjectIds":["../bad"]}',
  ])("falls back for malformed storage: %s", (stored) => {
    localStorage.setItem(STORAGE_KEY, stored);

    expect(readProjectCollapseSettings(ACCOUNT_ID).treeExpanded).toBe(true);
    expect(readProjectCollapseSettings(ACCOUNT_ID).collapsedProjectIds).toEqual(new Set());
  });

  it("keeps interaction usable when browser storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(readProjectCollapseSettings(ACCOUNT_ID)).toEqual({
      treeExpanded: true,
      unassignedExpanded: true,
      collapsedProjectIds: new Set(),
    });

    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(() => writeProjectCollapseSettings({
      treeExpanded: false,
      unassignedExpanded: false,
      collapsedProjectIds: new Set(["project-1"]),
    }, ACCOUNT_ID)).not.toThrow();
  });

  it("does not expose account A project ids to account B or claim the legacy device key", () => {
    localStorage.setItem(PROJECT_COLLAPSE_SETTINGS_KEY, JSON.stringify({
      collapsedProjectIds: ["legacy-project"],
    }));
    writeProjectCollapseSettings({
      treeExpanded: true,
      unassignedExpanded: true,
      collapsedProjectIds: new Set(["project-a"]),
    }, "account-a");

    expect(readProjectCollapseSettings("account-b").collapsedProjectIds).toEqual(new Set());
    expect(readProjectCollapseSettings("account-a").collapsedProjectIds).toEqual(
      new Set(["project-a"]),
    );
  });
});
