// Boundary: settings contracts for authenticated Cata Local Backend resources.

import type { ApprovalPolicy, SandboxMode } from "./conversation";

export type Theme = "catalyst" | "catalyst-dark";

export type UiLanguage = "zh-CN" | "en-US";

export interface AppearanceSettingsResource {
  theme: Theme;
  language: UiLanguage;
}

export interface PrivacySettingsResource {
  showReasoning: boolean;
}

export interface PermissionSettingsResource {
  approvalPolicy: ApprovalPolicy;
  sandbox: SandboxMode;
}

export interface SettingsResource {
  revision: number;
  appearance: AppearanceSettingsResource;
  privacy: PrivacySettingsResource;
  permissions: PermissionSettingsResource;
}

export interface SettingsUpdateRequest {
  expectedRevision: number;
  appearance: AppearanceSettingsResource;
  privacy: PrivacySettingsResource;
  permissions: PermissionSettingsResource;
  confirmDangerousAccess: boolean;
}

export type AutoCompactScope = "total" | "bodyAfterPrefix";

export interface AutoCompactSettingsResource {
  enabled: boolean;
  thresholdTokens?: number;
  scope: AutoCompactScope;
}

export type AutoCompactSettingsRequest = AutoCompactSettingsResource;
