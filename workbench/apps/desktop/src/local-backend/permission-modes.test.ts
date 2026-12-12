import { describe, expect, it } from "vitest";

import { permissionModeFromSettings, permissionModeSettings } from "./permission-modes";

describe("interactive Agent permission modes", () => {
  it("defaults a workspace-write Agent to user approval", () => {
    expect(permissionModeFromSettings({
      approvalPolicy: "onRequest",
      sandbox: "workspaceWrite",
    })).toBe("ask");
    expect(permissionModeFromSettings()).toBe("fullAccess");
    expect(permissionModeSettings("ask")).toEqual({
      approvalPolicy: "onRequest",
      approvalsReviewer: "user",
      sandbox: "workspaceWrite",
    });
  });

  it("preserves explicitly configured full access", () => {
    expect(permissionModeFromSettings({
      approvalPolicy: "never",
      sandbox: "dangerFullAccess",
    })).toBe("fullAccess");
  });
});
