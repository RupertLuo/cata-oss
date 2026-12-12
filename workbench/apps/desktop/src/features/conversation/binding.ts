import { accountAuthorityIdentity } from "../../local-backend/contracts";
import type {
  TaskDataSourceSelection,
  TaskDataSourceResource,
} from "../../local-backend/contracts/data-sources";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type {
  ArtifactListResource,
  ArtifactResource,
  InteractionResponse,
  PendingInteraction,
  PermissionMode,
  PlacementTarget,
  ReasoningEffort,
  SettingsResource,
  SkillReference,
  ThreadResource,
  ThreadStartOrigin,
  TurnAttachment,
  TurnStartRequest,
  TurnSteerRequest,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  permissionModeFromSettings,
  permissionModeSettings,
} from "../../local-backend/permission-modes";
import { downloadArtifact } from "../../platform/artifact-download";
import { recordBestEffortFailureHandler } from "../../platform/error-diagnostics";
import type { ConversationCommandPort } from "../../state/commands/ports";
import {
  selectComposerModels,
  selectReadyModel,
  type WorkbenchState,
  type WorkbenchStore,
} from "../../state/workbench-store";
import type { FollowUpDraft } from "./follow-up-queue";
import { createThreadStartRequest } from "./thread-start";

export interface ConversationSendInput {
  dataSources?: TaskDataSourceSelection;
  modelId?: string;
  prompt: string;
  skills: SkillReference[];
  attachments: TurnAttachment[];
  reasoningEffort: ReasoningEffort;
  permissionMode: PermissionMode;
}

export interface ConversationBindingState {
  sourceAuthorityKey?: string;
  sourceServers?: WorkbenchState["integration"]["mcp"];
  sourceAccount?: WorkbenchState["account"];
  sourceProviderCatalog?: WorkbenchState["providerCatalog"];
  sourceCatalogStatus?: WorkbenchState["catalogStatus"];
  activeThreadId: string | null;
  capabilities: WorkbenchState["capabilities"];
  compactingThreadIds: WorkbenchState["compactingThreadIds"];
  contextUsageByThread: WorkbenchState["contextUsageByThread"];
  discardedGuidanceRevision: WorkbenchState["discardedGuidanceRevision"];
  retiredThreadIds: WorkbenchState["retiredThreadIds"];
  discardedGuidance: WorkbenchState["discardedGuidance"];
  draft: boolean;
  failure: WorkbenchState["failure"];
  historyRerunBySource: WorkbenchState["historyRerunBySource"];
  threadHistoryByThread: WorkbenchState["threadHistoryByThread"];
  interactions: WorkbenchState["interactions"];
  models: ReturnType<typeof selectComposerModels>;
  selectedModelId: string | null;
  settings: SettingsResource | null;
  threads: WorkbenchState["threads"];
}

export interface ConversationBindingActions {
  listPptTemplates?(): Promise<
    import("../../local-backend/ppt-pro/contracts").PptProTemplate[]
  >;
  loadPptTemplatePreview?(templateId: string): Promise<Blob>;
  importPptTemplate?(request: import("../../local-backend/ppt-pro/contracts").PptProTemplateImportRequest): Promise<import("../../local-backend/ppt-pro/contracts").PptProTemplate>;
  recompilePptTemplate?(templateId: string): Promise<import("../../local-backend/ppt-pro/contracts").PptProTemplate>;
  readTaskDataSources?(threadId: string): Promise<TaskDataSourceResource>;
  writeTaskDataSources?(
    threadId: string,
    revision: number,
    selection: TaskDataSourceSelection,
    requestId: string,
  ): Promise<TaskDataSourceResource>;

  compact(threadId: string): void;
  deleteThread(threadId: string): void;
  downloadArtifact(artifact: ArtifactResource): Promise<unknown>;
  forkThread(threadId: string): Promise<unknown>;
  guideFollowUp(
    threadId: string,
    turnId: string,
    draft: FollowUpDraft,
  ): Promise<unknown>;
  historicalRerun(
    threadId: string,
    itemId: string,
    prompt: string,
  ): Promise<unknown>;
  interrupt(threadId: string, turnId: string): void;
  listArtifacts(): Promise<ArtifactListResource>;
  loadOlderThreadHistory(threadId: string): Promise<void>;
  launch(
    origin: ThreadStartOrigin,
    input: ConversationSendInput,
  ): Promise<void>;
  newThread(origin?: ThreadStartOrigin, placement?: PlacementTarget): void;
  prewarm(skills: SkillReference[]): Promise<void>;
  respond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  selectModel(
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  selectReasoningEffort(
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  selectThreadModel(
    threadId: string | null,
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  selectThreadReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  selectThread(threadId: string): void;
  send(input: ConversationSendInput): Promise<void>;
  startFollowUp(threadId: string, draft: FollowUpDraft): Promise<unknown>;
  resendDiscardedGuidance(id: string): Promise<void>;
  dismissDiscardedGuidance(id: string): void;
}

export interface ConversationBinding {
  state: ConversationBindingState;
  actions: ConversationBindingActions;
}

export function initialDraftThread(activeThreadId: string | null): boolean {
  return activeThreadId === null;
}

export function useConversationBinding(
  store: WorkbenchStore,
  commands: ConversationCommandPort,
): ConversationBinding {
  const state = useStore(
    store,
    useShallow((current) => ({
      sourceAuthorityKey: `${current.serviceInstanceId}:${accountAuthorityIdentity(current.account)}`,
      sourceServers: current.integration.mcp,
      sourceAccount: current.account,
      activeThreadId: current.activeThreadId,
      capabilities: current.capabilities,
      catalogStatus: current.catalogStatus,
      compactingThreadIds: current.compactingThreadIds,
      contextUsageByThread: current.contextUsageByThread,
      discardedGuidanceRevision: current.discardedGuidanceRevision,
      retiredThreadIds: current.retiredThreadIds,
      discardedGuidance: current.discardedGuidance,
      failure: current.failure,
      historyRerunBySource: current.historyRerunBySource,
      threadHistoryByThread: current.threadHistoryByThread,
      interactions: current.interactions,
      providerCatalog: current.providerCatalog,
      selectedModelId: current.selectedModelId,
      settings: current.settings,
      threads: current.threads,
    })),
  );
  const [draftThread, setDraftThread] = useState(() =>
    initialDraftThread(state.activeThreadId),
  );
  const [draftOrigin, setDraftOrigin] = useState<ThreadStartOrigin>({
    type: "standard",
  });
  const submissionGeneration = useRef(0);
  const draft = draftThread || state.activeThreadId === null;

  useEffect(() => {
    if (state.activeThreadId !== null || draftThread) return;
    commands.setDraftPlacement({ type: "temporary" });
    setDraftOrigin({ type: "standard" });
    setDraftThread(true);
  }, [commands, draftThread, state.activeThreadId]);

  const startNativeThread = useCallback(
    (
      skills: SkillReference[],
      initialPlacement: PlacementTarget,
      reasoningEffort: ReasoningEffort,
      permissionMode: PermissionMode,
      origin: ThreadStartOrigin = draftOrigin,
      activate = true,
      modelId?: string,
    ) => {
      const model = selectReadyModel(store.getState(), modelId);
      if (!model) {
        throw new LocalApiError(409, {
          code: "model_unavailable",
          message: "The selected Cata model is unavailable.",
          action: "Choose a verified model in Provider settings and retry.",
        });
      }
      return commands.startThread(
        createThreadStartRequest(
          skills,
          model,
          initialPlacement,
          reasoningEffort,
          permissionModeSettings(permissionMode),
          origin,
        ),
        { activate },
      );
    },
    [commands, draftOrigin, store],
  );

  const models = useMemo(
    () => selectComposerModels(store.getState()),
    [state.catalogStatus, state.providerCatalog, store],
  );
  const selectedModelId = useMemo(
    () => selectReadyModel(store.getState())?.modelId ?? null,
    [state.catalogStatus, state.providerCatalog, state.selectedModelId, store],
  );
  const bindingState = useMemo<ConversationBindingState>(
    () => ({
      sourceAuthorityKey: state.sourceAuthorityKey,
      sourceServers: state.sourceServers,
      sourceAccount: state.sourceAccount,
      sourceProviderCatalog: state.providerCatalog,
      sourceCatalogStatus: state.catalogStatus,
      activeThreadId: state.activeThreadId,
      capabilities: state.capabilities,
      compactingThreadIds: state.compactingThreadIds,
      contextUsageByThread: state.contextUsageByThread,
      discardedGuidanceRevision: state.discardedGuidanceRevision,
      retiredThreadIds: state.retiredThreadIds,
      discardedGuidance: state.discardedGuidance,
      draft,
      failure: state.failure,
      historyRerunBySource: state.historyRerunBySource,
      threadHistoryByThread: state.threadHistoryByThread,
      interactions: state.interactions,
      models,
      selectedModelId,
      settings: state.settings,
      threads: state.threads,
    }),
    [draft, models, selectedModelId, state],
  );

  const actions = useMemo<ConversationBindingActions>(
    () => ({
      compact: (threadId) => {
        void commands.compactThread(threadId);
      },
      deleteThread: (threadId) => {
        void commands.deleteThread(threadId);
      },
      downloadArtifact: (artifact) => downloadArtifact(commands, artifact),
      forkThread: async (threadId) => {
        const result = await commands.forkThread(threadId);
        flushSync(() => setDraftThread(false));
        return result;
      },
      guideFollowUp: (threadId, turnId, followUp) =>
        commands.guideTurn(threadId, turnId, followUpTurnRequest(followUp)),
      historicalRerun: (threadId, itemId, prompt) =>
        commands.rerunFromMessage(threadId, itemId, prompt),
      interrupt: (threadId, turnId) => {
        void commands.interruptTurn(threadId, turnId);
      },
      listArtifacts: () => commands.listArtifacts(),
      loadOlderThreadHistory: (threadId) =>
        commands.loadOlderThreadHistory(threadId),
      launch: (origin, input) => {
        commands.setDraftPlacement({ type: "temporary" });
        submissionGeneration.current += 1;
        const generation = submissionGeneration.current;
        return sendConnectedTurn({
          ...input,
          commands,
          draftThread: true,
          leaveDraftMode: () => {
            if (submissionGeneration.current !== generation) return;
            flushSync(() => {
              setDraftOrigin({ type: "standard" });
              setDraftThread(false);
            });
          },
          startNativeThread: (
            skills,
            placement,
            reasoningEffort,
            permissionMode,
            modelId,
          ) =>
            startNativeThread(
              skills,
              placement,
              reasoningEffort,
              permissionMode,
              origin,
              true,
              modelId,
            ),
          store,
        });
      },
      newThread: (
        origin = { type: "standard" },
        placement = { type: "temporary" },
      ) => {
        commands.dismissConversationFailure();
        commands.selectDefaultModel();
        commands.setDraftPlacement(placement);
        submissionGeneration.current += 1;
        flushSync(() => {
          setDraftOrigin(origin);
          setDraftThread(true);
        });
      },
      prewarm: (skills) => commands.prewarmCapabilities(skills),
      respond: (interaction, response) =>
        commands.respondToInteraction(interaction, response),
      selectModel: async (modelId, reasoningEffort) => {
        const threadId = draft ? null : store.getState().activeThreadId;
        if (threadId) {
          await commands.updateThreadModel(threadId, modelId, reasoningEffort);
        } else commands.selectModel(modelId);
      },
      selectReasoningEffort: (reasoningEffort) => {
        const threadId = draft ? null : store.getState().activeThreadId;
        return threadId
          ? commands.updateThreadReasoningEffort(threadId, reasoningEffort)
          : undefined;
      },
      selectThreadModel: (threadId, modelId, reasoningEffort) =>
        threadId
          ? commands.updateThreadModel(threadId, modelId, reasoningEffort)
          : commands.selectModel(modelId),
      selectThreadReasoningEffort: (threadId, reasoningEffort) =>
        commands.updateThreadReasoningEffort(threadId, reasoningEffort),
      selectThread: (threadId) => {
        submissionGeneration.current += 1;
        flushSync(() => {
          commands.selectThread(threadId);
          setDraftOrigin({ type: "standard" });
          setDraftThread(false);
        });
        // error-policy: best-effort stale thread-open rejection cannot replace the authoritative current selection
        void commands
          .openThread(threadId)
          .catch(recordBestEffortFailureHandler("conversation.thread.open"));
      },
      listPptTemplates: commands.listPptProTemplates?.bind(commands),
      loadPptTemplatePreview: commands.readPptProTemplatePreview?.bind(commands),
      importPptTemplate: commands.importPptProTemplate?.bind(commands),
      recompilePptTemplate: commands.recompilePptProTemplate?.bind(commands),
      readTaskDataSources: commands.readTaskDataSources?.bind(commands),
      writeTaskDataSources: commands.writeTaskDataSources?.bind(commands),
      send: (input) => {
        const generation = submissionGeneration.current;
        return sendConnectedTurn({
          ...input,
          commands,
          draftThread: draft,
          leaveDraftMode: () => {
            if (submissionGeneration.current !== generation) return;
            flushSync(() => {
              setDraftOrigin({ type: "standard" });
              setDraftThread(false);
            });
          },
          startNativeThread: (
            skills,
            placement,
            reasoningEffort,
            permissionMode,
            modelId,
          ) =>
            startNativeThread(
              skills,
              placement,
              reasoningEffort,
              permissionMode,
              undefined,
              true,
              modelId,
            ),
          store,
        });
      },
      startFollowUp: (threadId, followUp) =>
        commands.startTurn(threadId, followUpTurnRequest(followUp)),
      resendDiscardedGuidance: (id) => commands.resendDiscardedGuidance(id),
      dismissDiscardedGuidance: (id) => commands.dismissDiscardedGuidance(id),
    }),
    [commands, draft, startNativeThread, store],
  );

  return useMemo(
    () => ({ state: bindingState, actions }),
    [actions, bindingState],
  );
}

export async function sendConnectedTurn({
  attachments = [],
  commands,
  draftThread,
  leaveDraftMode,
  modelId,
  prompt,
  permissionMode = "fullAccess",
  reasoningEffort = "high",
  skills,
  startNativeThread,
  dataSources,
  store,
}: {
  attachments?: TurnAttachment[];
  dataSources?: TaskDataSourceSelection;
  commands: {
    writeTaskDataSources?(
      threadId: string,
      revision: number,
      selection: TaskDataSourceSelection,
      requestId: string,
    ): Promise<TaskDataSourceResource>;
    archiveThread?(threadId: string): Promise<unknown>;
    movePlacement(threadId: string, target: PlacementTarget): Promise<unknown>;
    setDraftPlacement(target: null): void;
    startTurn(threadId: string, request: TurnStartRequest): Promise<unknown>;
    steerTurn(
      threadId: string,
      turnId: string,
      request: TurnSteerRequest,
      fallback: TurnStartRequest,
    ): Promise<unknown>;
  };
  draftThread: boolean;
  leaveDraftMode(): void;
  modelId?: string;
  prompt: string;
  permissionMode?: PermissionMode;
  reasoningEffort?: ReasoningEffort;
  skills: SkillReference[];
  startNativeThread(
    skills: SkillReference[],
    initialPlacement: PlacementTarget,
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
    modelId?: string,
  ): Promise<Pick<ThreadResource, "id">>;
  store: Pick<WorkbenchStore, "getState">;
}): Promise<void> {
  const snapshot = store.getState();
  let threadId = draftThread ? null : snapshot.activeThreadId;
  let created = false;
  const runningTurn = threadId
    ? snapshot.threads[threadId]?.turns.find(
        (turn) => turn.state === "inProgress",
      )
    : undefined;
  if (!threadId) {
    const initialPlacement = snapshot.draftPlacement ?? { type: "temporary" };
    threadId = (
      await startNativeThread(
        skills,
        initialPlacement,
        reasoningEffort,
        permissionMode,
        modelId,
      )
    ).id;
    created = true;
  }
  const request: TurnStartRequest = {
    ...permissionModeSettings(permissionMode),
    prompt,
    reasoningEffort,
    attachments: attachments.map(turnAttachmentRequest),
    explicitSkills: created ? [] : skills,
    externalCapabilities: [],
  };
  if (threadId && runningTurn) {
    if (attachments.length > 0 || skills.length > 0) {
      throw new LocalApiError(409, {
        code: "turn_steer_attachments_unsupported",
        message:
          "Attachments and Skills cannot be changed while a Turn is running.",
        action:
          "Wait for the current Turn to finish, then retry with the preserved input.",
      });
    }
    try {
      await commands.steerTurn(threadId, runningTurn.id, { prompt }, request);
      return;
    } catch (error) {
      if (
        !(error instanceof LocalApiError) ||
        error.code !== "turn_no_active"
      ) {
        throw error;
      }
    }
  }
  try {
    if (created && dataSources) {
      if (!commands.writeTaskDataSources)
        throw new Error("Task source selection is unavailable");
      await commands.writeTaskDataSources(
        threadId,
        0,
        dataSources,
        crypto.randomUUID(),
      );
    }
    await commands.startTurn(threadId, request);
    if (created) commands.setDraftPlacement(null);
    leaveDraftMode();
  } catch (error) {
    if (created) {
      // A failed first turn must not leave an empty QuickStart task in the user's task list.
      if (commands.archiveThread) {
        // error-policy: best-effort empty-thread cleanup cannot replace the original start failure
        await commands
          .archiveThread(threadId)
          .catch(
            recordBestEffortFailureHandler("conversation.first-turn.cleanup"),
          );
      }
    }
    throw error;
  }
}

function turnAttachmentRequest(attachment: TurnAttachment): TurnAttachment {
  const request: TurnAttachment = {
    name: attachment.name,
    path: attachment.path,
    kind: attachment.kind,
  };
  return attachment.entryKind === "directory"
    ? {
        ...request,
        entryKind: "directory",
        files: (attachment.files ?? []).map(turnAttachmentRequest),
      }
    : request;
}

export function followUpTurnRequest(draft: FollowUpDraft): TurnStartRequest {
  return {
    ...permissionModeSettings(draft.permissionMode),
    prompt: draft.prompt,
    reasoningEffort: draft.reasoningEffort,
    attachments: draft.attachments.map(turnAttachmentRequest),
    explicitSkills: draft.skills,
    externalCapabilities: [],
  };
}
