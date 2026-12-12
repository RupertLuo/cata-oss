import type { ReactNode, RefObject } from "react";

import type {
  ArtifactListResource,
  ArtifactResource,
  CapabilityResource,
  ContextUsageResource,
  InteractionResponse,
  PendingInteraction,
  PermissionMode,
  PlacementTarget,
  ProjectResource,
  ReasoningEffort,
  SkillReference,
  TaskResource,
  ThreadResource,
  TurnAttachment,
} from "../../local-backend/contracts";
import type { DraftInsert } from "../../local-backend/transfer-station";
import type { PermissionDefaultChange } from "../../local-backend/permission-default";
import type {
  HistoryRerunStatus,
  ReadyModelSelection,
  WorkbenchState,
} from "../../state/workbench-store";
import type { ComposerDraftInjection } from "../composer/Composer";
import type {
  ConversationDraftSnapshot,
  ConversationDraftUpdater,
} from "./conversation-drafts";
import type { FollowUpDraft } from "./follow-up-queue";
import type { FollowUpQueueStore } from "./follow-up-queue-store";
import type { DiscardedGuidance } from "../../state/workbench-store";

export interface ConversationWorkspaceActions {
  onDownloadArtifact?: (artifact: ArtifactResource) => Promise<unknown>;
  onGuideFollowUp?: (
    threadId: string,
    turnId: string,
    draft: FollowUpDraft,
  ) => Promise<unknown>;
  onHistoricalRerun?: (
    threadId: string,
    itemId: string,
    prompt: string,
  ) => Promise<unknown>;
  onInterrupt(threadId: string, turnId: string): void;
  onListArtifacts?: () => Promise<ArtifactListResource>;
  onLoadOlderHistory?: (threadId: string) => Promise<void>;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  onPrewarm(skills: SkillReference[]): Promise<void>;
  onRespond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  onReasoningEffortChange?: (
    reasoningEffort: ReasoningEffort,
  ) => Promise<unknown> | void;
  onSend(
    prompt: string,
    skills: SkillReference[],
    attachments: TurnAttachment[],
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
  ): Promise<void>;
  onSelectModel?: (
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ) => Promise<unknown> | void;
  onStartFollowUp?: (
    threadId: string,
    draft: FollowUpDraft,
  ) => Promise<unknown>;
  onResendDiscardedGuidance?: (id: string) => Promise<unknown>;
  onDismissDiscardedGuidance?: (id: string) => void;
}

export type ConversationDraftInput = Omit<ComposerDraftInjection, "revision">;

export interface ConversationWorkspaceOptimisticSubmission {
  attachments: TurnAttachment[];
  knownUserItemIds: string[];
  prompt: string;
  revision: number;
}

export interface ConversationWorkspaceProps {
  actions: ConversationWorkspaceActions;
  active: boolean;
  attachmentInputEnabled?: boolean;
  capabilities: CapabilityResource[];
  contextUsage?: ContextUsageResource;
  composerKey?: string;
  disabled: boolean;
  /** Incremented when a manual Local Backend recovery invalidates pending execution. */
  recoveryRevision?: number;
  /** Incremented when hydration or a resync discarded guidance that was never observed. */
  discardedGuidanceRevision?: number;
  /** Guidance whose delivery could not be confirmed; the customer decides whether to resend it. */
  discardedGuidance?: DiscardedGuidance[];
  externalOptimisticSubmission?: ConversationWorkspaceOptimisticSubmission | null;
  fixedSkillLabel?: string;
  /** Queued follow-ups owned above this workspace so a task switch cannot drop them. */
  followUpQueue?: FollowUpQueueStore;
  historyRerunStatus?: HistoryRerunStatus;
  historyStatus?: WorkbenchState["threadHistoryByThread"][string];
  initialDraft?: ConversationDraftSnapshot;
  initialDraftPrompt?: string;
  initialSkills?: SkillReference[];
  inputLabel?: string;
  interactions: PendingInteraction[];
  leadingControl?: ReactNode;
  deliveryTemplates?: import("../delivery-templates/DeliveryTemplatePicker").DeliveryTemplateCatalog;
  lockedSkillIds?: string[];
  maximumAttachmentLeaves?: number;
  models: ReadyModelSelection[];
  /** Optional shell toolbar destination; data and actions remain owned by this workspace. */
  navigationContainerRef?: RefObject<HTMLDivElement | null>;
  onActivityChange?: (active: boolean) => void;
  onCreateProject?: () =>
    Promise<ProjectResource | null | void> | ProjectResource | null | void;
  onExternalOptimisticClear?: () => void;
  onDraftChange?: (draft: ConversationDraftSnapshot) => boolean | void;
  onDraftRecovery?: (
    update: ConversationDraftUpdater,
  ) => ConversationDraftSnapshot | undefined;
  onDraftPromptChange?: (prompt: string) => void;
  onOpenProject?: () =>
    Promise<ProjectResource | null | void> | ProjectResource | null | void;
  onOpenProviderSettings?: () => void;
  onResolveTransferStationItem?: (itemId: string) => Promise<DraftInsert>;
  onTransferStationItemResult?: (itemId: string, error: string | null) => void;
  onPlacementChange?: (target: PlacementTarget) => Promise<void> | void;
  permissionMode: PermissionMode;
  /** Records an explicitly authorized change as the standing permission default. */
  onPermissionModeChange?: (change: PermissionDefaultChange) => void;
  placementFailure?: WorkbenchState["placementFailure"];
  placementValue?: PlacementTarget;
  projects?: ProjectResource[];
  renderWelcome?: (
    injectDraft: (draft: ConversationDraftInput) => void,
  ) => ReactNode;
  retainedHistoryForkId?: string;
  selectedModelId: string | null;
  showAddButton?: boolean;
  showContext?: boolean;
  showModel?: boolean;
  showPermissionMode?: boolean;
  showPlacement?: boolean;
  showReasoning?: boolean;
  showSkillPicker?: boolean;
  statusBanners?: ReactNode;
  tasksByProject?: Record<string, TaskResource[]>;
  thread?: ThreadResource;
  threads: Record<string, ThreadResource>;
}
