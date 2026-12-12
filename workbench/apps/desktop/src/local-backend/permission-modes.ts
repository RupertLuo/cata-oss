import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  PermissionMode,
  PermissionSettingsResource,
  SandboxMode,
} from "./contracts";

export interface PermissionModeSettings {
  approvalPolicy: ApprovalPolicy;
  approvalsReviewer: ApprovalsReviewer;
  sandbox: SandboxMode;
}

export function permissionModeSettings(mode: PermissionMode): PermissionModeSettings {
  if (mode === "ask") {
    return { approvalPolicy: "onRequest", approvalsReviewer: "user", sandbox: "workspaceWrite" };
  }
  if (mode === "fullAccess") {
    return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "dangerFullAccess" };
  }
  return { approvalPolicy: "onRequest", approvalsReviewer: "autoReview", sandbox: "workspaceWrite" };
}

export function permissionModeFromSettings(
  settings?: PermissionSettingsResource | null,
): PermissionMode {
  if (settings?.sandbox === "dangerFullAccess") return "fullAccess";
  if (!settings) return "fullAccess";
  return "ask";
}
