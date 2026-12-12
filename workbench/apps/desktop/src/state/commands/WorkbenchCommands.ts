import type { TaskDataSourceSelection } from "../../local-backend/contracts/data-sources";
// Boundary: Workbench command facade; explicitly composes domain command owners.

import type {
  AccountLoginRequest,
  AccountLoginV2Request,
  AccountPasswordResetCompleteRequest,
  AccountPasswordResetStartRequest,
  AccountRedeemRequest,
  AccountRegisterRequest,
  AccountRegisterStartRequest,
  AccountRegisterVerifyRequest,
  AccountSnapshot,
  AutoCompactSettingsRequest,
  AutoCompactSettingsResource,
  AutomationDefinition,
  AutomationDraft,
  AutomationRun,
  CredentialDeleteResource,
  CredentialMutationResource,
  EventEnvelope,
  IntegrationCatalogResource,
  IntegrationMcpResource,
  FileInvalidationResource,
  FilePageResource,
  FileRootTarget,
  FileSearchResource,
  InteractionResponse,
  LocalProfilesSnapshot,
  McpOauthStartResource,
  McpServerUpsertRequest,
  MeetingTranscriptionResource,
  MeetingTranscriptionStartRequest,
  PendingInteraction,
  PlacementResource,
  PlacementTarget,
  PluginGrantResource,
  ProjectOpenRequest,
  ProjectResource,
  ReasoningEffort,
  RuntimeDiagnosticResource,
  SettingsResource,
  SettingsUpdateRequest,
  SkillReference,
  TaskArchiveStrategy,
  TaskCreateRequest,
  TaskResource,
  ThreadResource,
  ThreadPluginGrantsResource,
  ThreadStartRequest,
  ThreadSkillDefaultsResource,
  TurnStartRequest,
  TurnStartResource,
  TurnSteerRequest,
  TodoAiCreateRequest,
  TodoListResource,
  TodoListUpdateRequest,
} from "../../local-backend/contracts";
import { recordBestEffortFailureHandler } from "../../platform/error-diagnostics";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import type { AppFailure } from "../../local-backend/app-failure";
import { createRequestId } from "../../local-backend/request-id";
import type {
  PptProCapability,
  PptProConversationStart,
  PptProConversationStartRequest,
  PptProTemplate,
  PptProTemplateImportRequest,
} from "../../local-backend/ppt-pro/contracts";
import type { EventOutcome } from "../event-reducer";
import { MeetingController } from "../meeting/controller";
import { ResearchRepositoryCommands } from "../research-repository/commands";
import { SelectedChannelCommands } from "../selected-channel/commands";
import type { WorkbenchStore } from "../workbench-store";
import { AutomationCommands } from "./AutomationCommands";
import type { RequestIdFactory } from "./command-context";
import { EventSyncCoordinator } from "./EventSyncCoordinator";
import { IntegrationCommands } from "./IntegrationCommands";
import { MutationCoordinator } from "./mutation-coordinator";
import { opaqueMutationIntent } from "./mutation-intent";
import { RuntimeCommands } from "./RuntimeCommands";
import { SettingsCommands } from "./SettingsCommands";
import { ThreadCommands } from "./ThreadCommands";
import { WorkspaceCommands } from "./WorkspaceCommands";
import { TransferStationCommands } from "../transfer-station/commands";

export class WorkbenchCommands {
  readonly #client: LocalApiClient;
  readonly #mutations: MutationCoordinator;
  readonly #automationCommands: AutomationCommands;
  readonly #eventSyncCoordinator: EventSyncCoordinator;
  readonly #integrationCommands: IntegrationCommands;
  readonly #runtimeCommands: RuntimeCommands;
  readonly #settingsCommands: SettingsCommands;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  readonly #threadCommands: ThreadCommands;
  readonly #workspaceCommands: WorkspaceCommands;
  readonly selectedChannel: SelectedChannelCommands;
  readonly researchRepository: ResearchRepositoryCommands;
  readonly transferStation: TransferStationCommands;
  readonly meeting: MeetingController;

  constructor(
    client: LocalApiClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.#client = client;
    this.#requestId = requestId;
    this.#store = store;
    this.#mutations = new MutationCoordinator(store, requestId);
    const context = {
      client,
      mutations: this.#mutations,
      requestId,
      store,
    };
    let runtimeCommands!: RuntimeCommands;
    let threadCommands!: ThreadCommands;
    this.#automationCommands = new AutomationCommands(context);
    this.#integrationCommands = new IntegrationCommands(context);
    this.#settingsCommands = new SettingsCommands(context);
    this.#workspaceCommands = new WorkspaceCommands(context, {
      archiveThread: (threadId) => threadCommands.archiveThread(threadId),
      isHydrationCurrent: (generation) =>
        runtimeCommands.isHydrationCurrent(generation),
    });
    this.#threadCommands = threadCommands = new ThreadCommands(context, {
      onThreadMetadataChanged: () => this.#workspaceCommands.reconcileFileRefreshes(),
      onTurnTerminal: (threadId, turnId) => this.#workspaceCommands.acceptTerminalTurn(threadId, turnId),
      acceptPlacementReadFailure: (threadId, error) =>
        this.#workspaceCommands.acceptPlacementReadFailure(threadId, error),
      acceptPlacementReadSuccess: (threadId) =>
        this.#workspaceCommands.acceptPlacementReadSuccess(threadId),
      acceptWorkspaceMutationCommit: () =>
        this.#workspaceCommands.acceptWorkspaceMutationCommit(),
      projectIdForThread: (threadId) =>
        this.#workspaceCommands.projectIdForThread(threadId),
      movePlacement: (threadId, target) =>
        this.#workspaceCommands.movePlacement(threadId, target),
    });
    this.selectedChannel = new SelectedChannelCommands(
      client,
      store,
      requestId,
    );
    this.researchRepository = new ResearchRepositoryCommands(
      client,
      store,
      requestId,
    );
    this.transferStation = new TransferStationCommands(
      client.transferStation,
      store,
      requestId,
    );
    this.meeting = new MeetingController(client.meeting, store, requestId);
    this.#runtimeCommands = runtimeCommands = new RuntimeCommands(context, {
      automation: this.#automationCommands,
      integration: this.#integrationCommands,
      meeting: this.meeting,
      researchRepository: this.researchRepository,
      selectedChannel: this.selectedChannel,
      settings: this.#settingsCommands,
      threads: this.#threadCommands,
      transferStation: this.transferStation,
      workspace: this.#workspaceCommands,
    });
    this.#eventSyncCoordinator = new EventSyncCoordinator({
      automation: this.#automationCommands,
      client,
      integration: this.#integrationCommands,
      meeting: this.meeting,
      mutations: this.#mutations,
      researchRepository: this.researchRepository,
      runtime: {
        hydrate: (afterSequence) =>
          this.#runtimeCommands.hydrate(afterSequence),
        hydrateAuthoritativeThrough: (sequence) =>
          this.#runtimeCommands.hydrateAuthoritativeThrough(sequence),
        invalidateHydration: (options) =>
          this.#runtimeCommands.invalidateHydration(options),
      },
      selectedChannel: this.selectedChannel,
      settings: this.#settingsCommands,
      store,
      threads: this.#threadCommands,
      transferStation: this.transferStation,
      workspace: this.#workspaceCommands,
    });
  }

  listLaunchers() {
    return this.#client.listLaunchers();
  }

  readTodos(): Promise<TodoListResource> {
    return this.#client.readTodos();
  }

  updateTodos(request: TodoListUpdateRequest): Promise<TodoListResource> {
    return this.#client.updateTodos(request, this.#requestId("todos-update"));
  }

  aiCreateTodos(request: TodoAiCreateRequest): Promise<TodoListResource> {
    return this.#client.aiCreateTodos(
      request,
      this.#requestId("todos-ai-create"),
    );
  }

  listArtifacts() {
    return this.#client.listArtifacts();
  }

  listPptProTemplates(): Promise<PptProTemplate[]> {
    return this.#client.listPptProTemplates();
  }

  readPptProTemplatePreview(templateId: string): Promise<Blob> {
    return this.#client.readPptProTemplatePreview(templateId);
  }

  readPptProCapability(): Promise<PptProCapability> {
    return this.#client.readPptProCapability();
  }

  async importPptProTemplate(
    request: PptProTemplateImportRequest,
  ): Promise<PptProTemplate> {
    return this.#intentMutation(
      "ppt-pro.template.import",
      opaqueMutationIntent(request),
      "ppt-pro-template-import",
      (requestId) => this.#client.importPptProTemplate(request, requestId),
      false,
    );
  }

  async renamePptProTemplate(
    templateId: string,
    displayName: string,
  ): Promise<PptProTemplate> {
    return this.#mutation(
      `ppt-pro.template.rename:${templateId}`,
      "ppt-pro-template-rename",
      (requestId) =>
        this.#client.renamePptProTemplate(
          templateId,
          { displayName },
          requestId,
        ),
      () => true,
      false,
      opaqueMutationIntent(displayName),
    );
  }

  removePptProTemplate(templateId: string): Promise<void> {
    return this.#mutation(
      `ppt-pro.template.remove:${templateId}`,
      "ppt-pro-template-remove",
      (requestId) => this.#client.removePptProTemplate(templateId, requestId),
      () => true,
      false,
    );
  }

  recompilePptProTemplate(templateId: string): Promise<PptProTemplate> {
    return this.#mutation(
      `ppt-pro.template.recompile:${templateId}`,
      "ppt-pro-template-recompile",
      (requestId) =>
        this.#client.recompilePptProTemplate(templateId, requestId),
      () => true,
      false,
    );
  }

  async startPptProConversation(
    request: PptProConversationStartRequest,
  ): Promise<PptProConversationStart> {
    return this.#intentMutation(
      "ppt-pro.conversation.start",
      opaqueMutationIntent(request),
      "ppt-pro-conversation-start",
      (requestId) => this.#client.startPptProConversation(request, requestId),
      false,
    );
  }

  readArtifactContent(artifactId: string) {
    return this.#client.readArtifactContent(artifactId);
  }

  readMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.readMeetingTranscription();
  }

  refreshAccountUsage(): Promise<void> {
    return this.#runtimeCommands.refreshAccountUsage();
  }

  startMeetingTranscription(
    request: MeetingTranscriptionStartRequest,
  ): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.startMeetingTranscription(request);
  }

  stopMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.stopMeetingTranscription();
  }

  abortMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.abortMeetingTranscription();
  }

  hydrate(afterSequence?: number): Promise<void> {
    return this.#eventSyncCoordinator.hydrate(afterSequence);
  }

  dismissLegacyHistoryNotice(): void {
    this.#eventSyncCoordinator.dismissLegacyHistoryNotice();
  }

  refreshCatalog(): Promise<void> {
    return this.#settingsCommands.refreshCatalog();
  }

  refreshAutomations(): Promise<AutomationDefinition[]> {
    return this.#automationCommands.refreshAutomations();
  }

  loadMoreAutomations(): Promise<AutomationDefinition[]> {
    return this.#automationCommands.loadMoreAutomations();
  }

  createAutomation(draft: AutomationDraft): Promise<AutomationDefinition> {
    return this.#automationCommands.createAutomation(draft);
  }

  updateAutomation(
    automationId: string,
    expectedRevision: number,
    draft: AutomationDraft,
  ): Promise<AutomationDefinition> {
    return this.#automationCommands.updateAutomation(
      automationId,
      expectedRevision,
      draft,
    );
  }

  deleteAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<void> {
    return this.#automationCommands.deleteAutomation(
      automationId,
      expectedRevision,
    );
  }

  pauseAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<AutomationDefinition> {
    return this.#automationCommands.pauseAutomation(
      automationId,
      expectedRevision,
    );
  }

  resumeAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<AutomationDefinition> {
    return this.#automationCommands.resumeAutomation(
      automationId,
      expectedRevision,
    );
  }

  runAutomation(automationId: string): Promise<AutomationRun> {
    return this.#automationCommands.runAutomation(automationId);
  }

  cancelAutomation(
    runId: string,
    automationId: string,
  ): Promise<AutomationRun> {
    return this.#automationCommands.cancelAutomation(runId, automationId);
  }

  loadAutomationRuns(automationId: string): Promise<AutomationRun[]> {
    return this.#automationCommands.loadAutomationRuns(automationId);
  }

  loadMoreAutomationRuns(automationId: string): Promise<AutomationRun[]> {
    return this.#automationCommands.loadMoreAutomationRuns(automationId);
  }

  setAutomationDraft(
    automationId: string,
    draft: AutomationDraft | null,
  ): void {
    this.#automationCommands.setAutomationDraft(automationId, draft);
  }

  selectModel(modelId: string): void {
    this.#settingsCommands.selectModel(modelId);
  }

  selectDefaultModel(): void {
    this.#settingsCommands.selectDefaultModel();
  }

  storeCredential(
    providerId: string,
    value: string,
    baseUrl?: string | null,
  ): Promise<CredentialMutationResource> {
    return this.#settingsCommands.storeCredential(providerId, value, baseUrl);
  }

  revalidateCredential(
    providerId: string,
  ): Promise<CredentialMutationResource> {
    return this.#settingsCommands.revalidateCredential(providerId);
  }

  deleteCredential(providerId: string): Promise<CredentialDeleteResource> {
    return this.#settingsCommands.deleteCredential(providerId);
  }

  async login(request: AccountLoginRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(() => this.#settingsCommands.login(request));
  }

  async loginV2(request: AccountLoginV2Request): Promise<AccountSnapshot> {
    return this.#accountMutation(() => this.#settingsCommands.loginV2(request));
  }

  registerStart(request: AccountRegisterStartRequest): Promise<void> {
    return this.#settingsCommands.registerStart(request);
  }

  registerVerify(request: AccountRegisterVerifyRequest): Promise<void> {
    return this.#settingsCommands.registerVerify(request);
  }

  passwordResetStart(request: AccountPasswordResetStartRequest): Promise<void> {
    return this.#settingsCommands.passwordResetStart(request);
  }

  passwordResetComplete(
    request: AccountPasswordResetCompleteRequest,
  ): Promise<void> {
    return this.#settingsCommands.passwordResetComplete(request);
  }

  async register(request: AccountRegisterRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(() =>
      this.#settingsCommands.register(request),
    );
  }

  async redeem(request: AccountRedeemRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(() => this.#settingsCommands.redeem(request));
  }

  async logout(): Promise<AccountSnapshot> {
    return this.#accountMutation(() => this.#settingsCommands.logout());
  }

  async loadProjectFiles(
    projectId: string,
    directory = "",
    offset = 0,
    limit = 200,
  ): Promise<FilePageResource> {
    return this.#workspaceCommands.loadProjectFiles(
      projectId,
      directory,
      offset,
      limit,
    );
  }

  async loadFiles(
    target: FileRootTarget,
    directory = "",
    offset = 0,
    limit = 200,
  ): Promise<FilePageResource> {
    return this.#workspaceCommands.loadFiles(target, directory, offset, limit);
  }

  refreshFiles(
    target: FileRootTarget,
    directory = "",
    loadedCount = 0,
    pageSize = 200,
    signal?: AbortSignal,
  ): Promise<FilePageResource> {
    return this.#workspaceCommands.refreshFiles(target, directory, loadedCount, pageSize, signal);
  }

  requestFileRefresh(target: FileRootTarget): void {
    this.#workspaceCommands.requestFileRefresh(target);
  }

  async searchProjectFiles(
    projectId: string,
    query: string,
    limit = 50,
  ): Promise<FileSearchResource> {
    return this.#workspaceCommands.searchProjectFiles(projectId, query, limit);
  }

  async searchFiles(
    target: FileRootTarget,
    query: string,
    limit = 50,
  ): Promise<FileSearchResource> {
    return this.#workspaceCommands.searchFiles(target, query, limit);
  }

  async refreshProjectFileInvalidations(
    projectId: string,
  ): Promise<FileInvalidationResource> {
    return this.#workspaceCommands.refreshProjectFileInvalidations(projectId);
  }

  async refreshFileInvalidations(
    target: FileRootTarget,
  ): Promise<FileInvalidationResource> {
    return this.#workspaceCommands.refreshFileInvalidations(target);
  }

  invalidateFileRoot(target: FileRootTarget): void {
    this.#workspaceCommands.invalidateFileRoot(target);
  }

  async hydrateArchivedThreads(): Promise<void> {
    return this.#threadCommands.hydrateArchivedThreads();
  }

  async openProject(
    request: ProjectOpenRequest,
    options: { publishError?: boolean } = {},
  ): Promise<ProjectResource> {
    return this.#workspaceCommands.openProject(request, options);
  }

  async removeProject(projectId: string): Promise<void> {
    return this.#workspaceCommands.removeProject(projectId);
  }

  async renameProject(
    projectId: string,
    name: string,
  ): Promise<ProjectResource> {
    return this.#workspaceCommands.renameProject(projectId, name);
  }

  async relinkProject(
    projectId: string,
    root: string,
  ): Promise<ProjectResource> {
    return this.#workspaceCommands.relinkProject(projectId, root);
  }

  async archiveProjectThreads(projectId: string): Promise<void> {
    return this.#workspaceCommands.archiveProjectThreads(projectId);
  }

  async createTask(
    projectId: string,
    request: TaskCreateRequest,
  ): Promise<TaskResource> {
    return this.#workspaceCommands.createTask(projectId, request);
  }

  createGroup(
    projectId: string,
    parentGroupId: string | null,
    title: string,
  ): Promise<TaskResource> {
    return this.#workspaceCommands.createGroup(projectId, parentGroupId, title);
  }

  async renameTask(taskId: string, title: string): Promise<TaskResource> {
    return this.#workspaceCommands.renameTask(taskId, title);
  }

  renameGroup(groupId: string, title: string): Promise<TaskResource> {
    return this.#workspaceCommands.renameGroup(groupId, title);
  }

  async moveTask(
    taskId: string,
    parentTaskId: string | null,
  ): Promise<TaskResource> {
    return this.#workspaceCommands.moveTask(taskId, parentTaskId);
  }

  moveGroup(
    groupId: string,
    parentGroupId: string | null,
  ): Promise<TaskResource> {
    return this.#workspaceCommands.moveGroup(groupId, parentGroupId);
  }

  async archiveTask(
    taskId: string,
    strategy: TaskArchiveStrategy | null,
  ): Promise<void> {
    return this.#workspaceCommands.archiveTask(taskId, strategy);
  }

  archiveGroup(groupId: string, strategy: TaskArchiveStrategy): Promise<void> {
    return this.#workspaceCommands.archiveGroup(groupId, strategy);
  }

  setDraftPlacement(target: PlacementTarget | null): void {
    this.#workspaceCommands.setDraftPlacement(target);
  }

  async movePlacement(
    threadId: string,
    target: PlacementTarget,
  ): Promise<PlacementResource> {
    return this.#workspaceCommands.movePlacement(threadId, target);
  }

  moveThreadToGroup(
    threadId: string,
    projectId: string,
    groupId: string,
  ): Promise<PlacementResource> {
    return this.#workspaceCommands.moveThreadToGroup(
      threadId,
      projectId,
      groupId,
    );
  }

  async refreshIntegrations(): Promise<void> {
    return this.#integrationCommands.refreshIntegrations();
  }

  async refreshThreadIntegrations(threadId: string): Promise<void> {
    return this.#integrationCommands.refreshThreadIntegrations(threadId);
  }

  installPlugin(pluginId: string): Promise<IntegrationCatalogResource> {
    return this.#integrationCommands.installPlugin(pluginId);
  }

  uninstallPlugin(pluginId: string): Promise<IntegrationCatalogResource> {
    return this.#integrationCommands.uninstallPlugin(pluginId);
  }

  setSkillEnabled(
    name: string,
    enabled: boolean,
  ): Promise<IntegrationCatalogResource> {
    return this.#integrationCommands.setSkillEnabled(name, enabled);
  }

  upsertMcpServer(
    name: string,
    request: McpServerUpsertRequest,
  ): Promise<IntegrationMcpResource> {
    return this.#integrationCommands.upsertMcpServer(name, request);
  }

  removeMcpServer(name: string): Promise<IntegrationMcpResource> {
    return this.#integrationCommands.removeMcpServer(name);
  }

  startMcpOauth(name: string): Promise<McpOauthStartResource> {
    return this.#integrationCommands.startMcpOauth(name);
  }

  reloadMcpServers(): Promise<IntegrationMcpResource> {
    return this.#integrationCommands.reloadMcpServers();
  }

  async updateThreadSkillDefaults(
    threadId: string,
    skills: SkillReference[],
  ): Promise<ThreadSkillDefaultsResource> {
    return this.#integrationCommands.updateThreadSkillDefaults(
      threadId,
      skills,
    );
  }

  async updateThreadPluginGrants(
    threadId: string,
    grants: PluginGrantResource[],
  ): Promise<ThreadPluginGrantsResource> {
    return this.#integrationCommands.updateThreadPluginGrants(threadId, grants);
  }

  readTaskDataSources(threadId: string) {
    return this.#integrationCommands.readTaskDataSources(threadId);
  }
  writeTaskDataSources(
    threadId: string,
    revision: number,
    selection: TaskDataSourceSelection,
    requestId: string,
  ) {
    return this.#integrationCommands.writeTaskDataSources(
      threadId,
      revision,
      selection,
      requestId,
    );
  }

  prewarmCapabilities(skills: SkillReference[]): Promise<void> {
    return this.#threadCommands.prewarmCapabilities(skills);
  }

  async startThread(
    request: ThreadStartRequest,
    options: { activate?: boolean } = {},
  ): Promise<ThreadResource> {
    return this.#threadCommands.startThread(request, options);
  }

  async renameThread(threadId: string, name: string): Promise<ThreadResource> {
    return this.#threadCommands.renameThread(threadId, name);
  }

  async updateThreadModel(
    threadId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<ThreadResource> {
    return this.#threadCommands.updateThreadModel(
      threadId,
      modelId,
      reasoningEffort,
    );
  }

  async updateThreadReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<ThreadResource> {
    return this.#threadCommands.updateThreadReasoningEffort(
      threadId,
      reasoningEffort,
    );
  }

  async setThreadPinned(threadId: string, pinned: boolean): Promise<void> {
    return this.#threadCommands.setThreadPinned(threadId, pinned);
  }

  async archiveThread(threadId: string): Promise<void> {
    return this.#threadCommands.archiveThread(threadId);
  }

  async unarchiveThread(threadId: string): Promise<ThreadResource> {
    return this.#threadCommands.unarchiveThread(threadId);
  }

  async forkThread(
    threadId: string,
    lastTurnId?: string,
  ): Promise<ThreadResource> {
    return this.#threadCommands.forkThread(threadId, lastTurnId);
  }

  async rerunFromMessage(
    threadId: string,
    itemId: string,
    replacementPrompt?: string,
  ): Promise<{ thread: ThreadResource; turn: TurnStartResource }> {
    return this.#threadCommands.rerunFromMessage(
      threadId,
      itemId,
      replacementPrompt,
    );
  }

  async rollbackLastTurn(threadId: string): Promise<ThreadResource> {
    return this.#threadCommands.rollbackLastTurn(threadId);
  }

  startTurn(
    threadId: string,
    request: TurnStartRequest,
  ): Promise<TurnStartResource> {
    return this.#threadCommands.startTurn(threadId, request);
  }

  steerTurn(
    threadId: string,
    turnId: string,
    request: TurnSteerRequest,
    fallback: TurnStartRequest,
  ): Promise<void> {
    return this.#threadCommands.steerTurn(threadId, turnId, request, fallback);
  }

  resendDiscardedGuidance(id: string): Promise<void> {
    return this.#threadCommands.resendDiscardedGuidance(id);
  }

  dismissDiscardedGuidance(id: string): void {
    this.#threadCommands.dismissDiscardedGuidance(id);
  }

  async guideTurn(
    threadId: string,
    turnId: string,
    replacement: TurnStartRequest,
  ): Promise<void> {
    return this.#threadCommands.guideTurn(threadId, turnId, replacement);
  }

  async readThread(threadId: string): Promise<ThreadResource> {
    return this.#threadCommands.readThread(threadId);
  }

  async openThread(threadId: string): Promise<ThreadResource> {
    return this.#threadCommands.openThread(threadId);
  }

  async loadOlderThreadHistory(threadId: string): Promise<void> {
    return this.#threadCommands.loadOlderThreadHistory(threadId);
  }

  async resumeThread(threadId: string): Promise<ThreadResource> {
    return this.#threadCommands.resumeThread(threadId);
  }

  async deleteThread(threadId: string): Promise<void> {
    return this.#threadCommands.deleteThread(threadId);
  }

  dismissConversationFailure(): void {
    this.#threadCommands.invalidateOpenAuthority();
    this.#mutations.clearVisiblePublishedFailure();
  }

  compactThread(threadId: string): Promise<void> {
    return this.#threadCommands.compactThread(threadId);
  }

  updateAutoCompactSettings(
    request: AutoCompactSettingsRequest,
  ): Promise<AutoCompactSettingsResource> {
    return this.#settingsCommands.updateAutoCompactSettings(request);
  }

  updateSettings(request: SettingsUpdateRequest): Promise<SettingsResource> {
    return this.#settingsCommands.updateSettings(request);
  }

  refreshSettings(): Promise<SettingsResource> {
    return this.#settingsCommands.refreshSettings();
  }

  pauseMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.pauseMeetingTranscription();
  }

  resumeMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    return this.#runtimeCommands.resumeMeetingTranscription();
  }

  async refreshDataHealth(): Promise<void> {
    return this.#settingsCommands.refreshDataHealth();
  }

  async readLocalProfiles(): Promise<LocalProfilesSnapshot> {
    return this.#settingsCommands.readLocalProfiles();
  }

  async selectLocalProfile(
    accountId: string | null,
  ): Promise<LocalProfilesSnapshot> {
    return this.#settingsCommands.selectLocalProfile(accountId);
  }

  refreshRuntimeDiagnostics(): Promise<RuntimeDiagnosticResource> {
    return this.#settingsCommands.refreshRuntimeDiagnostics();
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    return this.#threadCommands.interruptTurn(threadId, turnId);
  }

  async respondToInteraction(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void> {
    return this.#threadCommands.respondToInteraction(interaction, response);
  }

  selectThread(threadId: string): void {
    const previousThreadId = this.#store.getState().activeThreadId;
    this.#threadCommands.selectThread(threadId);
    if (
      previousThreadId !== threadId &&
      this.#store.getState().activeThreadId === threadId
    ) {
      // error-policy: best-effort integration refresh cannot replace the authoritative thread selection
      void this.#integrationCommands
        .refreshThreadIntegrations(threadId)
        .catch(
          recordBestEffortFailureHandler(
            "integration.thread-selection-refresh",
          ),
        );
    }
  }

  acceptEvent(event: EventEnvelope): EventOutcome {
    return this.#eventSyncCoordinator.acceptEvent(event);
  }

  acceptEvents(events: EventEnvelope[]): EventOutcome {
    return this.#eventSyncCoordinator.acceptEvents(events);
  }

  resync(afterSequence?: number): Promise<void> {
    return this.#eventSyncCoordinator.resync(afterSequence);
  }

  connectEvents(
    onLive?: () => void,
    onTerminalFailure?: (failure: AppFailure) => void,
  ): () => void {
    return this.#eventSyncCoordinator.connectEvents(onLive, onTerminalFailure);
  }

  async #accountMutation(
    operation: () => Promise<AccountSnapshot>,
  ): Promise<AccountSnapshot> {
    const previous = this.#store.getState().account;
    const account = await operation();
    this.#eventSyncCoordinator.acceptAccountMutation(previous, account);
    if (account.access === "active") {
      await Promise.all([
        this.#settingsCommands.refreshCatalog(),
        // error-policy: best-effort automation refresh cannot replace the committed account transition
        this.#automationCommands
          .refreshAutomations()
          .then(
            () => undefined,
            recordBestEffortFailureHandler("automation.account-refresh"),
          ),
      ]);
    }
    return account;
  }

  async #mutation<T>(
    scope: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    canCommit: () => boolean = () => true,
    publishError = true,
    intent = scope,
  ): Promise<T> {
    return this.#mutations.intentMutation({
      family: scope,
      intent,
      prefix,
      operation,
      canCommit,
      publishError,
    });
  }

  #intentMutation<T>(
    family: string,
    intent: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    publishError = true,
  ): Promise<T> {
    return this.#mutations.intentMutation({
      family,
      intent,
      prefix,
      operation,
      publishError,
    });
  }
}
