// Boundary: Renderer projection store; owns client-only view state derived from authoritative Local Backend resources.

import { createStore, type StoreApi } from "zustand/vanilla";

import { CURRENT_FLASH_MODEL_ID, isLegacyFlashModelId } from "./model-selection-policy";

import type { AppFailure } from "../local-backend/app-failure";

import type {
  AccountSnapshot,
  AccountUsageResource,
  AutoCompactSettingsResource,
  DataHealthResource,
  AutomationDefinition,
  AutomationDraft,
  AutomationRun,
  CapabilityResource,
  ContextUsageResource,
  CredentialEntryResource,
  CredentialStatus,
  FileInvalidationResource,
  FilePageResource,
  FileSearchResource,
  IntegrationCatalogResource,
  IntegrationMcpResource,
  MeetingTranscriptionResource,
  PendingInteraction,
  PlacementResource,
  PlacementTarget,
  ProviderCatalogResource,
  ProductState,
  ProjectResource,
  ReasoningEffort,
  RuntimeDiagnosticResource,
  SettingsResource,
  TaskResource,
  ThreadPluginGrantsResource,
  ThreadDisplayMetadata,
  ThreadResource,
  TurnStartRequest,
  ThreadSkillDefaultsResource,
} from "../local-backend/contracts";
import type { DesktopUpdateState } from "./desktop-update";
import {
  initialSelectedChannelState,
  type SelectedChannelState,
} from "./selected-channel";
import { idleMeetingTranscription } from "./meeting-transcription";
import {
  initialBrokerReportsState,
  type BrokerReportsState,
} from "./research-repository/broker-reports/state";
import { initialMeetingState, type MeetingState } from "./meeting/state";
import {
  initialTransferStationState,
  type TransferStationState,
} from "./transfer-station/state";

export { initialSelectedChannelState } from "./selected-channel";
export type { SelectedChannelState } from "./selected-channel";

export type ConnectionState =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "closed";

export interface DiscardedGuidance {
  id: string;
  threadId: string;
  prompt: string;
  request: TurnStartRequest;
}

export interface WorkbenchState {
  rootState: ProductState;
  connection: ConnectionState;
  revision: number;
  account: AccountSnapshot;
  accountUsage: AccountUsageResource | null;
  desktopUpdate: DesktopUpdateState | null;
  capabilities: CapabilityResource[];
  providerCatalog: ProviderCatalogResource | null;
  credentials: CredentialEntryResource[];
  catalogStatus: "idle" | "loading" | "ready" | "error";
  catalogFailure: AppFailure | null;
  selectedModelId: string | null;
  credentialMutationByProvider: Record<string, "store" | "revalidate" | "delete">;
  integration: IntegrationSlice;
  threads: Record<string, ThreadResource>;
  threadOrder: string[];
  threadMetadata: Record<string, ThreadDisplayMetadata>;
  threadHistoryByThread: Record<string, ThreadHistoryStatus>;
  archivedThreads: Record<string, ThreadResource>;
  archivedThreadOrder: string[];
  archivedThreadsFailure: AppFailure | null;
  activeThreadId: string | null;
  projects: Record<string, ProjectResource>;
  projectOrder: string[];
  tasksByProject: Record<string, TaskResource[]>;
  placements: Record<string, PlacementResource>;
  activeProjectId: string | null;
  filePagesByRoot: Record<string, Record<string, FilePageResource>>;
  fileSearchByRoot: Record<string, FileSearchResource>;
  fileInvalidationsByRoot: Record<string, FileInvalidationResource>;
  fileRefreshVersionsByRoot: Record<string, number>;
  draftPlacement: PlacementTarget | null;
  placementMovingThreadIds: Record<string, true>;
  placementFailure: AppFailure | null;
  interactions: Record<string, PendingInteraction>;
  compactingThreadIds: Record<string, true>;
  /**
   * Incremented whenever hydration or a resync discards guidance that was sent but never observed
   * in the thread. A lost response cannot prove whether it ran, so the conversation returns those
   * drafts to the customer instead of dropping or replaying them.
   */
  discardedGuidanceRevision: number;
  /**
   * Guidance that was accepted by the Local Backend but never observed in the thread before a
   * hydration or resync dropped its record. A lost response cannot prove whether the Runtime ran
   * it, so it is neither replayed nor discarded here — the customer decides.
   */
  discardedGuidance: DiscardedGuidance[];
  /**
   * Threads the customer explicitly retired by archiving or deleting, most recent last and bounded.
   * Absence from the thread maps is not proof: archiving drops a thread from `threads` before the
   * archived list loads, and a hydration can be in flight. Anything holding per-thread work needs
   * this positive signal instead of guessing from absence.
   */
  retiredThreadIds: string[];
  contextUsageByThread: Record<string, ContextUsageResource>;
  autoCompactSettings: AutoCompactSettingsResource | null;
  savingAutoCompactSettings: boolean;
  automation: AutomationSlice;
  settings: SettingsResource | null;
  savingSettings: boolean;
  settingsFailure: AppFailure | null;
  dataHealth: DataHealthResource | null;
  refreshingDataHealth: boolean;
  runtimeDiagnostics: RuntimeDiagnosticResource | null;
  refreshingRuntimeDiagnostics: boolean;
  runtimeDiagnosticsFailure: AppFailure | null;
  meetingTranscription: MeetingTranscriptionResource;
  meeting: MeetingState;
  selectedChannel: SelectedChannelState;
  researchRepository: {
    brokerReports: BrokerReportsState;
  };
  transferStation: TransferStationState;
  historyRerunBySource: Record<string, HistoryRerunStatus>;
  legacyHistoryNotice: boolean;
  serviceInstanceId: string | null;
  lastSequence: number;
  resyncRequired: boolean;
  failure: AppFailure | null;
}

export interface AutomationSlice {
  definitions: Record<string, AutomationDefinition>;
  order: string[];
  definitionsHasMore: boolean;
  definitionsCapped: boolean;
  runsByDefinition: Record<string, AutomationRun[]>;
  runsHasMoreByDefinition: Record<string, boolean>;
  refreshing: boolean;
  mutationById: Record<string, AutomationMutation>;
  draftById: Record<string, AutomationDraft>;
  failure: AppFailure | null;
}

export const initialAutomationSlice: AutomationSlice = {
  definitions: {},
  order: [],
  definitionsHasMore: false,
  definitionsCapped: false,
  runsByDefinition: {},
  runsHasMoreByDefinition: {},
  refreshing: false,
  mutationById: {},
  draftById: {},
  failure: null,
};

export interface IntegrationSlice {
  catalog: IntegrationCatalogResource | null;
  mcp: IntegrationMcpResource | null;
  threadSkillDefaults: Record<string, ThreadSkillDefaultsResource>;
  threadPluginGrants: Record<string, ThreadPluginGrantsResource>;
  refreshing: boolean;
  threadRefreshing: Record<string, true>;
  mutations: Record<string, IntegrationMutationStatus>;
  failure: AppFailure | null;
}

export const initialIntegrationSlice: IntegrationSlice = {
  catalog: null,
  mcp: null,
  threadSkillDefaults: {},
  threadPluginGrants: {},
  refreshing: false,
  threadRefreshing: {},
  mutations: {},
  failure: null,
};

export type IntegrationMutationStatus =
  | { status: "pending" }
  | { status: "failed"; failure: AppFailure };

export interface HistoryRerunStatus {
  forkThreadId?: string;
  phase: "forking" | "reading" | "resetting" | "starting";
  failure?: AppFailure;
  noticeFailure?: AppFailure;
}

export interface ThreadHistoryStatus {
  nextCursor: string | null;
  activeTurnId: string | null;
  loadingOlder: boolean;
  failure: AppFailure | null;
}

export type AutomationMutation =
  | "create"
  | "update"
  | "delete"
  | "pause"
  | "resume"
  | "run"
  | "cancel";

export type WorkbenchStore = StoreApi<WorkbenchState>;

export function initialWorkbenchState(): WorkbenchState {
  return {
    rootState: "booting",
    connection: "idle",
    revision: 0,
    account: {
      authenticated: false,
      access: "signedOut",
      accountEpoch: 0,
      authoritySource: "live",
      capabilities: [],
    },
    accountUsage: null,
    desktopUpdate: null,
    capabilities: [],
    providerCatalog: null,
    credentials: [],
    catalogStatus: "idle",
    catalogFailure: null,
    selectedModelId: null,
    credentialMutationByProvider: {},
    integration: initialIntegrationSlice,
    threads: {},
    threadOrder: [],
    threadMetadata: {},
    threadHistoryByThread: {},
    archivedThreads: {},
    archivedThreadOrder: [],
    archivedThreadsFailure: null,
    activeThreadId: null,
    projects: {},
    projectOrder: [],
    tasksByProject: {},
    placements: {},
    activeProjectId: null,
    filePagesByRoot: {},
    fileSearchByRoot: {},
    fileInvalidationsByRoot: {},
    fileRefreshVersionsByRoot: {},
    draftPlacement: null,
    placementMovingThreadIds: {},
    placementFailure: null,
    interactions: {},
    compactingThreadIds: {},
    discardedGuidanceRevision: 0,
    discardedGuidance: [],
    retiredThreadIds: [],
    contextUsageByThread: {},
    autoCompactSettings: null,
    savingAutoCompactSettings: false,
    automation: initialAutomationSlice,
    settings: null,
    savingSettings: false,
    settingsFailure: null,
    dataHealth: null,
    refreshingDataHealth: false,
    runtimeDiagnostics: null,
    refreshingRuntimeDiagnostics: false,
    runtimeDiagnosticsFailure: null,
    meetingTranscription: idleMeetingTranscription(),
    meeting: initialMeetingState(),
    selectedChannel: initialSelectedChannelState(),
    researchRepository: {
      brokerReports: initialBrokerReportsState(),
    },
    transferStation: initialTransferStationState(),
    historyRerunBySource: {},
    legacyHistoryNotice: false,
    serviceInstanceId: null,
    lastSequence: 0,
    resyncRequired: false,
    failure: null,
  };
}

export function invalidatedIntegrationState(): Pick<WorkbenchState, "integration"> {
  return { integration: initialIntegrationSlice };
}

export function createWorkbenchStore(): WorkbenchStore {
  return createStore<WorkbenchState>(() => initialWorkbenchState());
}

export function selectOrderedThreadIds(state: WorkbenchState): string[] {
  return pinnedFirst(state.threadOrder, state.threadMetadata);
}

export function selectOrderedArchivedThreadIds(state: WorkbenchState): string[] {
  return pinnedFirst(state.archivedThreadOrder, state.threadMetadata);
}

export interface ReadyModelSelection {
  modelId: string;
  modelProvider: "catalyst";
  displayName: string;
  providerId: string;
  providerDisplayName: string;
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
}

export function selectReadyModel(
  state: WorkbenchState,
  modelId = state.selectedModelId,
): ReadyModelSelection | null {
  if (!modelId) return null;
  return selectReadyModels(state).find((model) => model.modelId === modelId) ?? null;
}

function catalogSelections(
  state: WorkbenchState,
  include: (model: { id: string; reserved: boolean }) => boolean,
): ReadyModelSelection[] {
  if (!state.providerCatalog) return [];
  const selections: ReadyModelSelection[] = [];
  for (const provider of state.providerCatalog.modelProviders) {
    if (!provider.selectable || !credentialReady(provider.credentialStatus)) continue;
    for (const model of provider.models) {
      if (!include(model)) continue;
      if (model.id.startsWith(`${provider.id}/`)) selections.push({
        modelId: model.id,
        modelProvider: "catalyst",
        displayName: model.displayName,
        providerId: provider.id,
        providerDisplayName: provider.displayName,
        supportedReasoningEfforts: model.supportedReasoningEfforts,
        defaultReasoningEffort: model.defaultReasoningEffort,
      });
    }
  }
  return selections;
}

export function selectReadyModels(state: WorkbenchState): ReadyModelSelection[] {
  // A reserved model belongs to a feature that starts its own threads with it;
  // offering it here would only produce a rejected thread start. Everything else
  // the account can reach stays in Runtime order.
  return catalogSelections(state, (model) => !model.reserved);
}

// What an ordinary conversation may run is exactly Runtime's non-reserved catalog.
export function selectComposerModels(state: WorkbenchState): ReadyModelSelection[] {
  return selectReadyModels(state);
}

// Resolves a model the picker withholds — a feature that owns a reserved model
// still has to render and run it. Callers must already know the thread is bound
// to that model; this deliberately bypasses both filters above.
export function selectFeatureModel(
  state: WorkbenchState,
  modelId: string,
): ReadyModelSelection | null {
  return catalogSelections(state, (model) => model.id === modelId)[0] ?? null;
}

// A reserved model belongs to a feature that fixed it deliberately — PPT Pro runs every
// deck on one. Telling that apart from a merely retired model matters wherever something
// rewrites a thread's model on the user's behalf: retiring is a decision to migrate off,
// reserving is a decision to stay put.
export function isReservedModel(state: WorkbenchState, modelId: string): boolean {
  return catalogSelections(
    state,
    (model) => model.id === modelId && model.reserved,
  ).length > 0;
}

export function reconcileSelectedModel(
  catalog: ProviderCatalogResource,
  current: string | null,
): string | null {
  const probe = {
    ...initialWorkbenchState(),
    catalogStatus: "ready" as const,
    providerCatalog: catalog,
  };
  // Keeping a selection the picker no longer offers would strand a returning user
  // on a model the product has retired, with no control to leave it.
  const selectable = new Set(selectComposerModels(probe).map((model) => model.modelId));
  // Upgrade only the new-task preference. Stored thread identities and the ready
  // catalog remain intact so old tasks still pass Runtime preflight.
  if (current && isLegacyFlashModelId(current) && selectable.has(CURRENT_FLASH_MODEL_ID)) {
    return CURRENT_FLASH_MODEL_ID;
  }
  if (current && selectable.has(current)) return current;
  if (selectable.has(catalog.defaultModel)) return catalog.defaultModel;
  const selectableFallback = selectComposerModels(probe)[0]?.modelId;
  if (selectableFallback) return selectableFallback;
  // The published model is unreachable for this account. Any ready model still
  // beats an empty selection, which leaves the composer permanently disabled —
  // but never a reserved one, which the command port would reject on send.
  if (selectReadyModel(probe, current)) return current;
  return selectReadyModels(probe)[0]?.modelId
    ?? null;
}

function credentialReady(status: CredentialStatus): boolean {
  return status === "verified" || status === "managed" || status === "environmentOverride";
}

export function selectHistoryRerunForActiveThread(
  state: WorkbenchState,
  activeThreadId: string | null,
): { sourceThreadId: string; status: HistoryRerunStatus } | undefined {
  if (!activeThreadId) return undefined;
  const direct = state.historyRerunBySource[activeThreadId];
  if (direct) return { sourceThreadId: activeThreadId, status: direct };
  const forkEntry = Object.entries(state.historyRerunBySource)
    .find(([, status]) => status.forkThreadId === activeThreadId);
  return forkEntry
    ? { sourceThreadId: forkEntry[0], status: forkEntry[1] }
    : undefined;
}

export function removeActiveThread(
  state: WorkbenchState,
  threadId: string,
): WorkbenchState {
  const threads = withoutKey(state.threads, threadId);
  const threadMetadata = withoutKey(state.threadMetadata, threadId);
  const placements = withoutKey(state.placements, threadId);
  const placementMovingThreadIds = withoutKey(
    state.placementMovingThreadIds,
    threadId,
  );
  const compactingThreadIds = withoutKey(state.compactingThreadIds, threadId);
  const contextUsageByThread = withoutKey(state.contextUsageByThread, threadId);
  const interactions = Object.fromEntries(
    Object.entries(state.interactions).filter(([, interaction]) => (
      interaction.threadId !== threadId
    )),
  );
  const threadOrder = state.threadOrder.filter((id) => id !== threadId);
  return {
    ...state,
    threads,
    threadMetadata,
    placements,
    placementMovingThreadIds,
    compactingThreadIds,
    contextUsageByThread,
    interactions,
    threadOrder,
    activeThreadId:
      state.activeThreadId === threadId
        ? null
        : state.activeThreadId,
  };
}

function pinnedFirst(
  order: string[],
  metadata: Record<string, ThreadDisplayMetadata>,
): string[] {
  return [
    ...order.filter((threadId) => metadata[threadId]?.pinned === true),
    ...order.filter((threadId) => metadata[threadId]?.pinned !== true),
  ];
}

function withoutKey<T>(values: Record<string, T>, key: string): Record<string, T> {
  if (!(key in values)) return values;
  const next = { ...values };
  delete next[key];
  return next;
}

export function upsertProjectTask(
  tasksByProject: Record<string, TaskResource[]>,
  task: TaskResource,
): Record<string, TaskResource[]> {
  const current = tasksByProject[task.projectId] ?? [];
  const existingIndex = current.findIndex((candidate) => candidate.id === task.id);
  return {
    ...tasksByProject,
    [task.projectId]: existingIndex === -1
      ? [...current, task]
      : current.map((candidate, index) => index === existingIndex ? task : candidate),
  };
}

export function removeArchivedProjectTask(
  tasksByProject: Record<string, TaskResource[]>,
  taskId: string,
  strategy: "reparentChildren" | "archiveSubtree" | null,
): Record<string, TaskResource[]> {
  return Object.fromEntries(
    Object.entries(tasksByProject).map(([projectId, tasks]) => {
      const archived = tasks.find((task) => task.id === taskId);
      if (!archived) return [projectId, tasks];
      if (strategy === "archiveSubtree") {
        const archivedIds = new Set([taskId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const task of tasks) {
            if (
              task.parentTaskId
              && archivedIds.has(task.parentTaskId)
              && !archivedIds.has(task.id)
            ) {
              archivedIds.add(task.id);
              changed = true;
            }
          }
        }
        return [projectId, tasks.filter((task) => !archivedIds.has(task.id))];
      }
      return [
        projectId,
        tasks
          .filter((task) => task.id !== taskId)
          .map((task) => task.parentTaskId === taskId
            ? { ...task, parentTaskId: archived.parentTaskId }
            : task),
      ];
    }),
  );
}
