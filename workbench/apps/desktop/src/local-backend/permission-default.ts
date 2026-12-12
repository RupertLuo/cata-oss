// Boundary: promotes a picked permission mode to the standing default. Owns the update
// request it builds; owns neither the transport nor the picker that triggers it.

import type { PermissionMode, SettingsResource, SettingsUpdateRequest } from "./contracts";
import { permissionModeSettings } from "./permission-modes";

export type PermissionDefaultChange =
  | { mode: "ask" }
  | { mode: "fullAccess"; dangerousAccessConfirmed: true };

/** Builds the settings update for an explicitly authorized default change. */
export function permissionDefaultUpdate(
  settings: SettingsResource,
  change: PermissionDefaultChange,
): SettingsUpdateRequest {
  const { approvalPolicy, sandbox } = permissionModeSettings(change.mode);
  return {
    expectedRevision: settings.revision,
    appearance: settings.appearance,
    privacy: settings.privacy,
    permissions: { approvalPolicy, sandbox },
    confirmDangerousAccess: change.mode === "fullAccess",
  };
}

/** Whether the stored settings already describe this mode, so nothing need be written. */
export function permissionDefaultMatches(
  settings: SettingsResource,
  mode: PermissionMode,
): boolean {
  const { approvalPolicy, sandbox } = permissionModeSettings(mode);
  return settings.permissions.approvalPolicy === approvalPolicy
    && settings.permissions.sandbox === sandbox;
}
