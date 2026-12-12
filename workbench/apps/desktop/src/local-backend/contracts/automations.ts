// Boundary: automations contracts for authenticated Cata Local Backend resources.

import type { FailureSnapshot } from "../app-failure";

export type AutomationSchedule =
  | { kind: "once"; at: string }
  | { kind: "cron"; expression: string; timezone: string };

export type AutomationFailurePolicy =
  | { kind: "stop" }
  | { kind: "retry"; maxAttempts: number; backoffSeconds: number };

export interface AutomationDraft {
  name: string;
  workspace: string;
  prompt: string;
  model: { providerId: string; modelId: string };
  permissionProfileId: string;
  privateSkills: string[];
  timeoutSeconds: number;
  overlapPolicy: "skip" | "queue";
  maxConcurrency: number;
  failurePolicy: AutomationFailurePolicy;
  schedule: AutomationSchedule;
}

export interface AutomationDefinition {
  id: string;
  revision: number;
  paused: boolean;
  nextRunAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  draft: AutomationDraft;
}

export interface AutomationListResource {
  data: AutomationDefinition[];
}

export interface AutomationDefinitionPageResource {
  representation: "page.v1";
  data: AutomationDefinition[];
  nextCursor: string | null;
}

export type AutomationMutationOperation =
  | "create"
  | "update"
  | "delete"
  | "pause"
  | "resume";

export interface AutomationMutationRecovery {
  recoveryId: string;
  automationId: string;
  operation: AutomationMutationOperation;
}

export interface AutomationMutationRecoveryListResource {
  data: AutomationMutationRecovery[];
}

export type AutomationRunState =
  | "queued"
  | "claimed"
  | "running"
  | "reconcileRequired"
  | "completed"
  | "failed"
  | "interrupted"
  | "attentionRequired";

export interface AutomationRun {
  id: string;
  automationId: string;
  definitionRevision: number;
  attempt: number;
  state: AutomationRunState;
  scheduledForMs: number;
  threadId: string | null;
  turnId: string | null;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs: number | null;
}

export interface AutomationRunListResource {
  data: AutomationRun[];
}

export interface AutomationRunPageResource {
  representation: "page.v1";
  data: AutomationRun[];
  nextCursor: string | null;
}

export interface AutomationUpdateRequest {
  expectedRevision: number;
  draft: AutomationDraft;
}

export interface AutomationRevisionRequest {
  expectedRevision: number;
}
