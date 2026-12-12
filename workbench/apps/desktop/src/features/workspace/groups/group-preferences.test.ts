import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  allocateColorSlot,
  GROUP_SETTINGS_V1_KEY,
  GROUP_SETTINGS_V2_KEY,
  readGroupPreferences,
  stableColorSlot,
  writeGroupPreferences,
} from "./group-preferences";

const ACCOUNT_ID = "account-a";
const v1Key = (accountId: string) => `${GROUP_SETTINGS_V1_KEY}.account.${accountId}`;
const v2Key = (accountId: string) => `${GROUP_SETTINGS_V2_KEY}.account.${accountId}`;

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("conversation group preferences", () => {
  it("imports the existing v1 collapsed group IDs", () => {
    localStorage.setItem(v1Key(ACCOUNT_ID), JSON.stringify({
      "project-1": ["group-2"],
      invalid: [4],
    }));

    expect(readGroupPreferences(ACCOUNT_ID)).toEqual({
      projects: {
        "project-1": {
          collapsedGroupIds: ["group-2"],
          colorSlotsByGroupId: {},
        },
      },
    });
    expect(localStorage.getItem(v2Key(ACCOUNT_ID))).toBeNull();
  });

  it("validates v2 project, collapsed and color-slot values", () => {
    localStorage.setItem(v2Key(ACCOUNT_ID), JSON.stringify({
      projects: {
        "project-1": {
          collapsedGroupIds: ["group-1", 4],
          colorSlotsByGroupId: { "group-1": 3, bad: 12, fraction: 1.5 },
        },
        invalid: "project",
      },
    }));

    expect(readGroupPreferences(ACCOUNT_ID)).toEqual({
      projects: {
        "project-1": {
          collapsedGroupIds: ["group-1"],
          colorSlotsByGroupId: { "group-1": 3 },
        },
      },
    });
  });

  it("allocates unused slots before stable reuse", () => {
    expect(allocateColorSlot("group-9", [0, 1, 3])).toBe(2);
    const reused = allocateColorSlot("group-9", [0, 1, 2, 3, 4, 5, 6, 7]);
    expect(reused).toBe(stableColorSlot("group-9"));
    expect(reused).toBeGreaterThanOrEqual(0);
    expect(reused).toBeLessThan(8);
    expect(stableColorSlot("group-9")).toBe(stableColorSlot("group-9"));
  });

  it("writes validated settings and reports unavailable storage", () => {
    const settings = {
      projects: {
        "project-1": {
          collapsedGroupIds: ["group-1"],
          colorSlotsByGroupId: { "group-1": 2 },
        },
      },
    };
    expect(writeGroupPreferences(settings, ACCOUNT_ID)).toBe(true);
    expect(JSON.parse(localStorage.getItem(v2Key(ACCOUNT_ID)) ?? "null")).toEqual(settings);

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("disabled");
    });
    expect(writeGroupPreferences(settings, ACCOUNT_ID)).toBe(false);
  });

  it("keeps project and group ids private to their product account", () => {
    const settings = {
      projects: {
        "project-a": {
          collapsedGroupIds: ["group-a"],
          colorSlotsByGroupId: { "group-a": 2 },
        },
      },
    };
    expect(writeGroupPreferences(settings, "account-a")).toBe(true);

    expect(readGroupPreferences("account-b")).toEqual({ projects: {} });
    expect(readGroupPreferences("account-a")).toEqual(settings);
  });
});
