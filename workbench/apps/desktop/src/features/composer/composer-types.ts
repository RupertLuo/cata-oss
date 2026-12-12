import type { AttachmentImportOptions } from "../../platform/turn-attachments";
import type { ReactNode } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import type {
  CapabilityResource,
  PlacementTarget,
  PermissionMode,
  ProjectResource,
  ReasoningEffort,
  SkillReference,
  TaskResource,
  TurnAttachment,
} from "../../local-backend/contracts";
import type { PermissionDefaultChange } from "../../local-backend/permission-default";
import type { DraftInsert } from "../../local-backend/transfer-station";
import type { ReadyModelSelection } from "../../state/workbench-store";
import type {
  ConversationDraftSnapshot,
  ConversationDraftUpdater,
} from "./conversation-draft";

export interface ComposerDraftInjection {
  attachments: TurnAttachment[];
  prompt?: string;
  quotes?: string[];
  revision: number;
  skills?: SkillReference[];
}

export interface ComposerProps {
  attachmentInputEnabled?: boolean;
  capabilities: CapabilityResource[];
  controlsLocked?: boolean;
  disabled: boolean;
  submitDisabled?: boolean;
  fixedSkillLabel?: string;
  focusRevision: number;
  injectedAttachments?: TurnAttachment[];
  injectedDraft?: ComposerDraftInjection | null;
  inputLabel?: string;
  initialDraft?: ConversationDraftSnapshot;
  initialReasoningEffort?: ReasoningEffort;
  initialPrompt?: string;
  initialSkills?: SkillReference[];
  initialPermissionMode?: PermissionMode;
  /** Records the chosen mode as the standing default when the surface permits it. */
  onPermissionModeChange?: (change: PermissionDefaultChange) => void;
  leadingControl?: ReactNode;
  deliveryTemplates?: import("../delivery-templates/DeliveryTemplatePicker").DeliveryTemplateCatalog;
  lockedSkillIds?: string[];
  maximumAttachmentLeaves?: number;
  onPlacementChange?: (target: PlacementTarget) => Promise<void> | void;
  onCreateProject?: () =>
    Promise<ProjectResource | null | void> | ProjectResource | null | void;
  onModelChange?: (
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ) => Promise<unknown> | void;
  onOpenProject?: () =>
    Promise<ProjectResource | null | void> | ProjectResource | null | void;
  onOpenProviderSettings?: () => void;
  onInspectAttachment?: (path: string) => Promise<TurnAttachment | null>;
  onInspectAttachments?: (paths: string[]) => Promise<TurnAttachment[]>;
  onInterrupt?: () => void;
  onImportAttachments?: (files: File[], source?: "drop" | "paste", options?: AttachmentImportOptions) => Promise<TurnAttachment[]>;
  onPickAttachments?: () => Promise<TurnAttachment[]>;
  onPickDirectories?: () => Promise<TurnAttachment[]>;
  onPrewarm: (skills: SkillReference[]) => Promise<void>;
  onDraftChange?: (draft: ConversationDraftSnapshot) => boolean | void;
  onDraftRecovery?: (
    update: ConversationDraftUpdater,
  ) => ConversationDraftSnapshot | undefined;
  onPromptChange?: (prompt: string) => void;
  onReasoningEffortChange?: (
    reasoningEffort: ReasoningEffort,
  ) => Promise<unknown> | void;
  onResolveTransferStationItem?: (itemId: string) => Promise<DraftInsert>;
  onTransferStationItemResult?: (itemId: string, error: string | null) => void;
  onSend: (
    prompt: string,
    skills: SkillReference[],
    attachments: TurnAttachment[],
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
  ) => Promise<void>;
  placementFailure?: AppFailure | null;
  placementValue?: PlacementTarget;
  projects?: ProjectResource[];
  models?: ReadyModelSelection[];
  selectedModelId?: string | null;
  showAddButton?: boolean;
  showContext?: boolean;
  showModel?: boolean;
  showPermissionMode?: boolean;
  showPlacement?: boolean;
  showReasoning?: boolean;
  showSkillReadyStatus?: boolean;
  showSkillPicker?: boolean;
  tasksByProject?: Record<string, TaskResource[]>;
  running?: boolean;
}
