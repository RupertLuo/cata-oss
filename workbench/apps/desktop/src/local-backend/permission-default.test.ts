import { describe, expect, it } from "vitest";

import type { SettingsResource } from "./contracts";
import { permissionDefaultMatches, permissionDefaultUpdate } from "./permission-default";

const settings: SettingsResource = {
  revision: 7,
  appearance: { theme: "catalyst-dark" } as SettingsResource["appearance"],
  privacy: { showReasoning: true },
  permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
};

describe("permission default", () => {
  it("builds Full Access only from an explicitly confirmed change", () => {
    const update = permissionDefaultUpdate(settings, {
      mode: "fullAccess",
      dangerousAccessConfirmed: true,
    });
    expect(update.permissions).toEqual({ approvalPolicy: "never", sandbox: "dangerFullAccess" });
    expect(update.confirmDangerousAccess).toBe(true);
    expect(update.expectedRevision).toBe(7);
    expect(update.appearance).toBe(settings.appearance);
    expect(update.privacy).toBe(settings.privacy);
  });

  it("does not claim dangerous confirmation when restoring Default Permissions", () => {
    const update = permissionDefaultUpdate(settings, { mode: "ask" });
    expect(update.permissions).toEqual({ approvalPolicy: "onRequest", sandbox: "workspaceWrite" });
    expect(update.confirmDangerousAccess).toBe(false);
  });

  it("recognises a mode that is already stored so no write is issued", () => {
    expect(permissionDefaultMatches(settings, "ask")).toBe(true);
    expect(permissionDefaultMatches(settings, "fullAccess")).toBe(false);
  });
});
