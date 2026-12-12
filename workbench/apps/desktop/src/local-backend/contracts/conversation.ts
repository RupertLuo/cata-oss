// Boundary: conversation contracts for authenticated Cata Local Backend resources.

import type { PlacementTarget } from "./workspace";

export type ApprovalPolicy = "untrusted" | "onRequest" | "never";

export type SandboxMode = "readOnly" | "workspaceWrite" | "dangerFullAccess";

export type ApprovalsReviewer = "user" | "autoReview";

export type PermissionMode = "ask" | "auto" | "fullAccess";

export type ReasoningEffort =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ThreadStartRequest {
  model?: string;
  modelProvider?: string;
  initialPlacement: PlacementTarget;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: SandboxMode;
  reasoningEffort?: ReasoningEffort;
  threadSource?: string;
  ephemeral?: boolean;
  skills?: SkillReference[];
}

export type ConversationOrigin = "standard" | "quickstart" | "meeting";

export type ThreadStartOrigin =
  | { type: "standard" }
  | { type: "quickstart"; launcherId: string }
  | { type: "meeting"; launcherId: string };

export type TurnState = "inProgress" | "completed" | "interrupted" | "failed";

export type ItemState = "streaming" | "completed";

export type ItemKind =
  | "userInput"
  | "userMessage"
  | "hookPrompt"
  | "agentMessage"
  | "reasoning"
  | "commandExecution"
  | "fileChange"
  | "mcpToolCall"
  | "dynamicToolCall"
  | "collabAgentToolCall"
  | "subAgentActivity"
  | "webSearch"
  | "plan"
  | "imageView"
  | "sleep"
  | "imageGeneration"
  | "reviewMode"
  | "contextCompaction"
  // Synthesized by codex-runtime-fold.ts from the `error` notification (not a wire item type).
  // Mirrors the official Codex desktop's inline `{type:'error'}` turn item.
  | "error"
  | "unknown";

export type WebSearchActionKind =
  "search" | "openPage" | "findInPage" | "other";

export interface ItemDetailResource {
  label: string;
  value: string;
}

export interface FileChangeResource {
  path: string;
  kind: string;
  diff: string;
  movePath?: string;
}

export interface ItemResource {
  id: string;
  kind: ItemKind;
  state: ItemState;
  text?: string;
  reasoningSummary?: string[];
  reasoningContent?: string[];
  command?: string;
  cwd?: string;
  output?: string;
  exitCode?: number;
  inputSummary?: string;
  errorMessage?: string;
  /** For `error` items: whether the Agent Runtime will retry (transient) vs terminal. */
  willRetry?: boolean;
  /**
   * For `error` items: the `codexErrorInfo` discriminant (`unauthorized`, `responseStreamDisconnected`,
   * …). A closed identifier set defined by the protocol schema, so unlike `additionalDetails` it
   * cannot carry upstream vendor or model identity.
   */
  errorKind?: string;
  /** For `error` items: the upstream HTTP status `codexErrorInfo` carried, when it carried one. */
  errorStatusCode?: number;
  details?: ItemDetailResource[];
  fileChanges?: FileChangeResource[];
  progressMessages?: string[];
  terminalInteractionCount?: number;
  toolNamespace?: string;
  toolName?: string;
  toolSuccess?: boolean;
  webSearchAction?: WebSearchActionKind;
  webSearchQueries?: string[];
  webSearchUrl?: string;
  webSearchPattern?: string;
  durationMs?: number;
  activityStatus?: string;
  savedPath?: string;
  resultAvailable?: boolean;
  diagnosticCode?: string;
}

export interface TurnResource {
  id: string;
  state: TurnState;
  items: ItemResource[];
  input?: TurnInputResource;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  errorMessage?: string;
}

export interface ThreadResource {
  id: string;
  name: string | null;
  preview: string;
  ephemeral: boolean;
  modelProvider: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  cwd: string;
  threadSource?: string;
  updatedAt?: number;
  recencyAt?: number;
  turns: TurnResource[];
}

export interface ThreadListResource {
  data: ThreadResource[];
  nextCursor: string | null;
}

export interface ThreadHistoryPageResource {
  representation: "history.v1";
  thread: ThreadResource;
  nextCursor: string | null;
  activeTurnId: string | null;
}

export interface ThreadSummaryResource {
  id: string;
  name: string | null;
  preview: string;
  ephemeral: boolean;
  modelProvider: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  cwd: string;
  threadSource?: string;
  updatedAt?: number;
  recencyAt?: number;
}

export interface ThreadSummaryListResource {
  representation: "summary.v1";
  data: ThreadSummaryResource[];
  nextCursor: string | null;
}

export interface ThreadDisplayMetadata {
  threadId: string;
  pinned: boolean;
}

export interface ThreadMetadataListResource {
  data: ThreadDisplayMetadata[];
}

export interface ThreadForkRequest {
  lastTurnId?: string;
}

export interface ThreadRollbackRequest {
  numTurns: number;
}

export interface ContextUsageResource {
  activeContextTokens: number;
  autoCompactScopeTokens: number;
  autoCompactScopeLimit?: number;
  fullContextWindowLimit?: number;
  tokensUntilCompaction?: number;
}

export interface ThreadListQuery {
  cursor?: string;
  limit?: number;
  archived?: boolean;
}

export interface SkillReference {
  id: string;
  version: string;
}

export interface ExternalCapabilityReference {
  pluginId: string;
  version: string;
  capabilityRootId: string;
}

export type TurnAttachmentKind = "file" | "image";

export interface TurnAttachment {
  name: string;
  path: string;
  kind: TurnAttachmentKind;
  /** Renderer-only presentation metadata. It is removed before the local API request. */
  entryKind?: "file" | "directory";
  previewUrl?: string;
  /** Renderer-only draft presentation metadata. It is removed before the local API request. */
  draftRole?: "imageEditTarget";
  /** Files expanded from an external directory, bounded by the desktop bridge. */
  files?: TurnAttachment[];
}

export interface TurnStartRequest {
  prompt: string;
  reasoningEffort?: ReasoningEffort;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: SandboxMode;
  attachments?: TurnAttachment[];
  explicitSkills?: SkillReference[];
  externalCapabilities?: ExternalCapabilityReference[];
}

export interface TurnSteerRequest {
  prompt: string;
}

export interface VisibleSkill extends SkillReference {
  displayName: string;
}

export interface SelectedSkill extends VisibleSkill {
  source: string;
}

export interface TurnPresentation {
  visibleSkills: VisibleSkill[];
  selectedSkills: SelectedSkill[];
}

export interface TurnInputResource {
  clientRequestId: string;
  attachments: TurnAttachment[];
}

export interface TurnStartResource {
  clientRequestId: string;
  threadId: string;
  turnId: string;
  presentation: TurnPresentation;
  input?: TurnInputResource;
}

export interface UserInputOption {
  label: string;
  description: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options?: UserInputOption[];
}

export type ElicitationMode = "form" | "openAiForm" | "url";

export type ElicitationFieldKind =
  "text" | "number" | "integer" | "boolean" | "select" | "multiSelect";

export interface ElicitationOption {
  value: string;
  label: string;
}

export interface ElicitationField {
  id: string;
  title: string;
  description?: string;
  required: boolean;
  kind: ElicitationFieldKind;
  options: ElicitationOption[];
  minLength?: number;
  maxLength?: number;
  format?: "email" | "uri" | "date" | "date-time";
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  defaultValue?: unknown;
}

export type ApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "acceptWithExecpolicyAmendment"
  | "applyNetworkPolicyAmendment"
  | "decline"
  | "cancel";

export interface ApprovalChoice {
  id: ApprovalDecision;
  label: string;
  persistenceScope?: "execPolicy" | "networkPolicy";
  persistenceMatch?:
    | { type: "execPolicy"; pattern: string[] }
    | {
        type: "networkPolicy";
        host: string;
        action: "allow" | "deny";
      };
}

export interface PendingInteraction {
  id: string;
  expiresAtMs: number;
  kind:
    | "commandApproval"
    | "fileApproval"
    | "userInput"
    | "permissionApproval"
    | "mcpElicitation";
  threadId: string;
  turnId?: string;
  itemId?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
  questions?: UserInputQuestion[];
  requestedNetwork?: boolean;
  readPaths?: string[];
  writePaths?: string[];
  serverName?: string;
  elicitationMode?: ElicitationMode;
  message?: string;
  elicitationFields?: ElicitationField[];
  url?: string;
  approvalChoices?: ApprovalChoice[];
  elicitationRenderable?: boolean;
}

export interface InteractionListResource {
  data: PendingInteraction[];
}

export type InteractionResponse =
  | {
      type: "approval";
      decision: ApprovalDecision;
    }
  | { type: "userInput"; answers: Record<string, string[]> }
  | {
      type: "permission";
      decision: "grant";
      scope: "turn" | "session";
    }
  | {
      type: "permission";
      decision: "decline" | "cancel";
    }
  | {
      type: "elicitation";
      action: "accept";
      content: Record<string, unknown>;
    }
  | { type: "elicitation"; action: "decline" | "cancel" };
