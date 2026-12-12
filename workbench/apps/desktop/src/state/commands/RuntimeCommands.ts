import type {
  AccountSnapshot,
  AccountUsageResource,
  AutomationDefinition,
  MeetingTranscriptionResource,
  MeetingTranscriptionStartRequest,
  SettingsResource,
  ThreadHistoryPageResource,
  ThreadResource,
  ThreadSummaryResource,
  ThreadPluginGrantsResource,
  ThreadSkillDefaultsResource,
} from "../../local-backend/contracts";
import { accountAuthorityIdentity } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import { idleMeetingTranscription } from "../meeting-transcription";
import { preserveThreadOrigin } from "../thread-reconcile";
import {
  initialAutomationSlice,
  initialSelectedChannelState,
  invalidatedIntegrationState,
  type WorkbenchState,
} from "../workbench-store";
import type { CommandContext } from "./command-context";
import type { IntegrationAuthorityReadToken } from "./IntegrationCommands";
import { toCommandFailure } from "./command-failure";
import { listAllThreadMetadata, listAllThreads } from "./thread-list-pagination";
import {
  recordBestEffortFailureOrNullHandler,
  recordFailure,
  recordFailureHandler,
} from "../../platform/error-diagnostics";

interface RuntimeCommandsDependencies {
  automation: {
    invalidate(): void;
    refreshAutomations(): Promise<AutomationDefinition[]>;
  };
  integration: {
    acceptThreadPluginRead(
      threadId: string,
      token: IntegrationAuthorityReadToken,
    ): boolean;
    acceptThreadSkillRead(
      threadId: string,
      token: IntegrationAuthorityReadToken,
    ): boolean;
    beginThreadPluginRead(threadId: string): IntegrationAuthorityReadToken;
    beginThreadSkillRead(threadId: string): IntegrationAuthorityReadToken;
    invalidateEpoch(): void;
    invalidateRequests(): void;
    refreshIntegrations(): Promise<void>;
  };
  meeting: {
    acceptUpdated(): Promise<void>;
    hardReset(): void;
    invalidate(): void;
  };
  researchRepository: {
    hardReset(): void;
    invalidate(): void;
  };
  selectedChannel: {
    hardReset(): void;
    softInvalidate(): void;
  };
  settings: {
    applyAppearanceForAuthority(
      owner: object,
      appearance: SettingsResource["appearance"],
      canApply: () => boolean,
    ): Promise<boolean>;
    beginAppearanceAuthority(): object;
    invalidate(): void;
    refreshCatalog(): Promise<void>;
  };
  threads: {
    clearCompletedInteractions(): void;
    invalidateAllHydrations(): void;
    invalidateArchivedHydration(): void;
  };
  transferStation?: {
    hardReset(): void;
    invalidate(): void;
    load(): Promise<void>;
  };
  workspace: {
    hydrateWorkspace(generation?: number): Promise<void>;
    requestCachedFileRefresh(): void;
    invalidateAuthority(resetRemovals?: boolean): void;
  };
}

export class RuntimeCommands {
  readonly #activeHydrations = new Set<number>();
  #hydrateGeneration = 0;
  #accountUsageGeneration = 0;
  #publishedHydrateFailure: AppFailure | null = null;

  constructor(
    private readonly context: CommandContext,
    private readonly dependencies: RuntimeCommandsDependencies,
  ) {}

  isHydrationCurrent(generation: number): boolean {
    return generation === this.#hydrateGeneration;
  }

  invalidateHydration(
    { preserveIntegrationReads = false }: { preserveIntegrationReads?: boolean } = {},
  ): boolean {
    const interrupted = this.#activeHydrations.size > 0;
    this.#hydrateGeneration += 1;
    // Ordinary events supersede hydration snapshots, not independent Integration reads.
    // Disconnects and recovery still retire those reads before they can publish late results.
    if (!preserveIntegrationReads) this.dependencies.integration.invalidateRequests();
    return interrupted;
  }

  async readMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.readMeetingTranscription();
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  async refreshAccountUsage(): Promise<void> {
    const beforeRead = this.context.store.getState();
    if (beforeRead.account.access !== "active") return;
    const authority = accountAuthorityIdentity(beforeRead.account);
    const hydration = this.#hydrateGeneration;
    const request = ++this.#accountUsageGeneration;
    const usage = await this.context.client.readAccountUsage().catch((error) => {
      recordFailure("account.usage.read", error);
      return unavailableAccountUsage();
    });
    const afterRead = this.context.store.getState();
    if (
      accountAuthorityIdentity(afterRead.account) !== authority
      || afterRead.serviceInstanceId !== beforeRead.serviceInstanceId
      || !this.isHydrationCurrent(hydration)
      || request !== this.#accountUsageGeneration
    ) return;
    this.context.store.setState({ accountUsage: usage });
  }

  async startMeetingTranscription(
    request: MeetingTranscriptionStartRequest,
  ): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.startMeetingTranscription(
      request,
      this.context.requestId("meeting-transcription-start"),
    );
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  async stopMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.stopMeetingTranscription(
      this.context.requestId("meeting-transcription-stop"),
    );
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  async pauseMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.pauseMeetingTranscription(
      this.context.requestId("meeting-transcription-pause"),
    );
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  async resumeMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.resumeMeetingTranscription(
      this.context.requestId("meeting-transcription-resume"),
    );
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  async abortMeetingTranscription(): Promise<MeetingTranscriptionResource> {
    const resource = await this.context.client.abortMeetingTranscription(
      this.context.requestId("meeting-transcription-abort"),
    );
    this.context.store.setState({ meetingTranscription: resource });
    return resource;
  }

  hydrate(afterSequence?: number): Promise<void> {
    return this.#hydrate(afterSequence, false);
  }

  hydrateAuthoritativeThrough(sequence: number): Promise<void> {
    return this.#hydrate(sequence, true);
  }

  async #hydrate(
    afterSequence?: number,
    replaceIncrementalState = false,
  ): Promise<void> {
    const {
      automation,
      integration,
      meeting,
      researchRepository,
      selectedChannel,
      settings,
      threads,
      transferStation,
      workspace,
    } = this.dependencies;
    settings.invalidate();
    automation.invalidate();
    selectedChannel.softInvalidate();
    researchRepository.invalidate();
    transferStation?.invalidate();
    meeting.invalidate();
    threads.invalidateAllHydrations();
    threads.invalidateArchivedHydration();
    // A same-authority resync invalidates reads without discarding known navigation
    // while optional placement reads recover. Actual authority changes clear it below.
    workspace.invalidateAuthority();
    const generation = ++this.#hydrateGeneration;
    const appearanceAuthority = settings.beginAppearanceAuthority();
    integration.invalidateRequests();
    this.#activeHydrations.add(generation);
    this.#clearHydrateFailure();
    const initialState = this.context.store.getState();
    const activeThreadAtHydrateStart = initialState.activeThreadId;
    const failureBaseline = initialState.failure;
    const settingsBaseline = initialState.settings;
    const settingsFailureBaseline = initialState.settingsFailure;
    const savingSettingsBaseline = initialState.savingSettings;
    this.context.store.setState({
      ...(initialState.serviceInstanceId === null
        ? {
            ...clearCatalogResources(),
            rootState: "booting" as const,
          }
        : {}),
      refreshingRuntimeDiagnostics: false,
    });
    try {
      const [bootstrap, snapshot] = await Promise.all([
        this.context.client.bootstrap(),
        this.context.client.snapshot(),
      ]);
      if (!this.isHydrationCurrent(generation)) return;
      const beforeCommit = this.context.store.getState();
      const serviceChanged =
        beforeCommit.serviceInstanceId !== bootstrap.serviceInstanceId;
      if (
        !serviceChanged
        && isOlderOrConflictingAuthority(beforeCommit.account, snapshot.account)
      ) {
        throw LocalApiError.contract();
      }
      const accountChanged =
        accountAuthorityIdentity(beforeCommit.account)
          !== accountAuthorityIdentity(snapshot.account);
      const mutationAuthorityChanged =
        serviceChanged || accountChanged || snapshot.account.access !== "active";
      if (mutationAuthorityChanged) {
        this.context.mutations.invalidateAuthority();
        selectedChannel.hardReset();
        researchRepository.hardReset();
        transferStation?.hardReset();
        meeting.hardReset();
      }
      if (serviceChanged || accountChanged) {
        this.context.store.setState({ credentialMutationByProvider: {} });
      }
      const integrationEpochChanged = serviceChanged || accountChanged;
      if (integrationEpochChanged) integration.invalidateEpoch();
      if (mutationAuthorityChanged) {
        workspace.invalidateAuthority(true);
      }
      const authoritativeSequence = serviceChanged
        ? (afterSequence ?? 0)
        : Math.max(
            beforeCommit.lastSequence,
            afterSequence ?? beforeCommit.lastSequence,
          );
      if (snapshot.account.access !== "active") {
        threads.clearCompletedInteractions();
        this.context.store.setState({
          rootState: snapshot.state,
          revision: snapshot.revision,
          account: snapshot.account,
          accountUsage: null,
          capabilities: [],
          providerCatalog: null,
          credentials: [],
          catalogStatus: "idle",
          catalogFailure: null,
          selectedModelId: null,
          credentialMutationByProvider: {},
          ...invalidatedIntegrationState(),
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
          placementFailure: null,
          interactions: {},
          compactingThreadIds: {},
          contextUsageByThread: {},
          autoCompactSettings: null,
          savingAutoCompactSettings: false,
          ...clearAutomationState(),
          selectedChannel: initialSelectedChannelState(),
          settings: null,
          savingSettings: false,
          settingsFailure: null,
          runtimeDiagnostics: null,
          refreshingRuntimeDiagnostics: false,
          runtimeDiagnosticsFailure: null,
          meetingTranscription: idleMeetingTranscription(),
          historyRerunBySource: {},
          serviceInstanceId: bootstrap.serviceInstanceId,
          lastSequence: authoritativeSequence,
          resyncRequired: false,
        });
        return;
      }
      if (snapshot.state === "degraded") {
        // Degraded authority exposes only owner-filtered local history. Do not probe optional
        // modules: their routes are intentionally absent because opening those stores can write.
        const [threadList, archivedThreadList] = await Promise.all([
          listAllThreads(this.context.client, false),
          listAllThreads(this.context.client, true),
        ]);
        if (!this.isHydrationCurrent(generation)) return;
        const threadIds = threadList.data.map((thread) => thread.id);
        const activeThreadIds = new Set(threadIds);
        const archivedThreads = archivedThreadList.data.filter(
          (thread) => !activeThreadIds.has(thread.id),
        );
        const archivedThreadIds = archivedThreads.map((thread) => thread.id);
        // error-policy: best-effort degraded history remains authoritative without optional display metadata
        const metadata = await listAllThreadMetadata(
          this.context.client,
          [...threadIds, ...archivedThreadIds],
        ).catch(recordBestEffortFailureOrNullHandler("local-api.listThreadMetadata"));
        if (!this.isHydrationCurrent(generation)) return;
        const current = this.context.store.getState();
        const authoritativeActivePage = replaceIncrementalState
          && !serviceChanged
          && !accountChanged
          && current.activeThreadId
          && threadIds.includes(current.activeThreadId)
          ? await this.context.client.readThreadHistory(current.activeThreadId)
          : null;
        const authoritativeActiveThread = authoritativeActivePage?.thread ?? null;
        if (!this.isHydrationCurrent(generation)) return;
        const byId = projectThreadList(
          threadList.data,
          currentAuthorityThreads(
            current,
            serviceChanged || accountChanged || replaceIncrementalState,
          ),
          null,
          currentAuthorityThreads(current, serviceChanged || accountChanged),
        );
        if (authoritativeActiveThread) {
          byId[authoritativeActiveThread.id] = preserveThreadOrigin(byId[authoritativeActiveThread.id], authoritativeActiveThread);
        }
        const metadataById = metadata
          ? Object.fromEntries(metadata.data.map((item) => [item.threadId, item]))
          : serviceChanged || accountChanged
            ? {}
            : current.threadMetadata;
        const archivedById = projectThreadList(
          archivedThreads,
          serviceChanged || accountChanged || replaceIncrementalState
            ? {}
            : current.archivedThreads,
          null,
          serviceChanged || accountChanged ? {} : current.archivedThreads,
        );
        const activeThreadId = !serviceChanged
          && !accountChanged
          && current.activeThreadId
          && byId[current.activeThreadId]
          ? current.activeThreadId
          : null;
        if (replaceIncrementalState && !mutationAuthorityChanged) {
          researchRepository.hardReset();
          transferStation?.hardReset();
          meeting.hardReset();
        }
        threads.clearCompletedInteractions();
        this.context.store.setState({
          rootState: "degraded",
          revision: snapshot.revision,
          account: snapshot.account,
          accountUsage: null,
          capabilities: [],
          providerCatalog: null,
          credentials: [],
          catalogStatus: "idle",
          catalogFailure: null,
          selectedModelId: null,
          credentialMutationByProvider: {},
          ...invalidatedIntegrationState(),
          threads: byId,
          threadOrder: threadIds,
          threadMetadata: metadataById,
          threadHistoryByThread: authoritativeActivePage
            ? {
                [authoritativeActivePage.thread.id]: historyStatus(authoritativeActivePage),
              }
            : {},
          archivedThreads: archivedById,
          archivedThreadOrder: archivedThreadIds,
          archivedThreadsFailure: null,
          activeThreadId,
          interactions: {},
          compactingThreadIds: {},
          contextUsageByThread: {},
          autoCompactSettings: null,
          savingAutoCompactSettings: false,
          ...clearAutomationState(),
          ...(replaceIncrementalState
            ? {
                projects: {},
                projectOrder: [],
                tasksByProject: {},
                placements: {},
                activeProjectId: null,
                settings: null,
                savingSettings: false,
                settingsFailure: null,
                meetingTranscription: idleMeetingTranscription(),
              }
            : {}),
          runtimeDiagnostics: null,
          refreshingRuntimeDiagnostics: false,
          runtimeDiagnosticsFailure: null,
          serviceInstanceId: bootstrap.serviceInstanceId,
          lastSequence: authoritativeSequence,
          resyncRequired: false,
        });
        return;
      }
      if (integrationEpochChanged) {
        this.context.store.setState({
          ...invalidatedIntegrationState(),
          selectedChannel: initialSelectedChannelState(),
        });
      }
      const [
        capabilityHydration,
        threadList,
        autoCompactSettings,
        interactions,
        settingsResource,
      ] = await Promise.all([
        this.context.client.listCapabilities().then(
          (capabilities) => ({
            capabilities,
            failure: null,
          }),
          (error: unknown) => ({
            capabilities: { data: [] },
            failure: toCommandFailure(error, {
              code: "capability_catalog_unavailable",
              message: "The capability catalog is unavailable.",
              action: "Reconnect Cata Local Backend and refresh the workspace.",
            }),
          }),
        ),
        listAllThreads(this.context.client, false),
        this.context.client.readAutoCompactSettings(),
        this.context.client.listInteractions(),
        this.context.client.readSettings(),
      ]);
      if (!this.isHydrationCurrent(generation)) return;
      const appearanceApplied = await settings.applyAppearanceForAuthority(
        appearanceAuthority,
        settingsResource.appearance,
        () => {
          const currentSettings = this.context.store.getState().settings;
          return this.isHydrationCurrent(generation)
            && (
              replaceIncrementalState
              || currentSettings === settingsBaseline
              || (currentSettings?.revision ?? 0) < settingsResource.revision
            );
        },
      );
      if (!this.isHydrationCurrent(generation)) return;
      const current = this.context.store.getState();
      const currentServiceChanged =
        current.serviceInstanceId !== bootstrap.serviceInstanceId;
      const commitSequence = currentServiceChanged
        ? (afterSequence ?? 0)
        : Math.max(
            current.lastSequence,
            afterSequence ?? current.lastSequence,
          );
      const threadIds = threadList.data.map((thread) => thread.id);
      const selectionState = this.context.store.getState();
      const selectionAuthorityChanged =
        serviceChanged
        || accountChanged
        || selectionState.serviceInstanceId !== bootstrap.serviceInstanceId
        || accountAuthorityIdentity(selectionState.account)
          !== accountAuthorityIdentity(snapshot.account);

      // Determine which conditional fetches are needed (all inputs are already available).
      const activeThreadIdToFetch = replaceIncrementalState
        && !selectionAuthorityChanged
        && selectionState.activeThreadId
        && threadIds.includes(selectionState.activeThreadId)
        ? selectionState.activeThreadId
        : null;
      // A running meeting job renders its own conversation from a thread the workbench never makes
      // active, and a replacing hydrate keeps turns only for the active one. Without this the
      // meeting timeline goes blank on every resync and stays blank until the next increment
      // rebuilds it. Reading its history also re-seeds the Local Backend projection for that
      // thread, which is what lets those increments land at all.
      const meetingJobThreadId = replaceIncrementalState && !selectionAuthorityChanged
        ? runningMeetingJobThreadId(selectionState)
        : null;
      const fetchMeetingJob = meetingJobThreadId
        && meetingJobThreadId !== selectionState.activeThreadId;

      // Parallel fetch: metadata + active thread + meeting job thread + transcription.
      // error-policy: best-effort thread hydration preserves authoritative history when optional display metadata is unavailable
      const [metadata, authoritativeActivePage, meetingJobHistory, meetingTranscription] =
        await Promise.all([
          listAllThreadMetadata(this.context.client, threadIds)
            .catch(recordBestEffortFailureOrNullHandler("local-api.listThreadMetadata")),
          activeThreadIdToFetch
            ? this.context.client.readThreadHistory(activeThreadIdToFetch)
            : null,
          // error-policy: best-effort meeting job history keeps the authoritative hydrate whole
          fetchMeetingJob
            ? this.context.client.readThreadHistory(meetingJobThreadId).catch(
                recordBestEffortFailureOrNullHandler("local-api.readThreadHistory.meetingJob"),
              )
            : null,
          replaceIncrementalState
            ? this.context.client.readMeetingTranscription()
            : null,
        ]);
      if (!this.isHydrationCurrent(generation)) return;

      const authoritativeActiveThread = authoritativeActivePage?.thread ?? null;
      const authoritativeMeetingJobThread = meetingJobHistory?.thread ?? null;
      const byId = projectThreadList(
        threadList.data,
        currentAuthorityThreads(
          selectionState,
          selectionAuthorityChanged || replaceIncrementalState,
        ),
        !replaceIncrementalState
          && selectionState.activeThreadId !== activeThreadAtHydrateStart
          ? selectionState.activeThreadId
          : null,
        currentAuthorityThreads(selectionState, selectionAuthorityChanged),
      );
      if (authoritativeActiveThread) {
        byId[authoritativeActiveThread.id] = preserveThreadOrigin(byId[authoritativeActiveThread.id], authoritativeActiveThread);
      }
      if (authoritativeMeetingJobThread) {
        byId[authoritativeMeetingJobThread.id] = preserveThreadOrigin(byId[authoritativeMeetingJobThread.id], authoritativeMeetingJobThread);
      }
      const previousActiveThreadId = selectionState.activeThreadId;
      const activeThreadId =
        !selectionAuthorityChanged
          && previousActiveThreadId
          && byId[previousActiveThreadId]
          ? previousActiveThreadId
          : null;
      let skillDefaults: ThreadSkillDefaultsResource | null = null;
      let pluginGrants: ThreadPluginGrantsResource | null = null;
      let skillReadToken: IntegrationAuthorityReadToken | null = null;
      let pluginReadToken: IntegrationAuthorityReadToken | null = null;
      if (activeThreadId) {
        skillReadToken = integration.beginThreadSkillRead(activeThreadId);
        pluginReadToken = integration.beginThreadPluginRead(activeThreadId);
        [skillDefaults, pluginGrants] = await Promise.all([
          // error-policy: best-effort optional thread skill defaults fall back to the authoritative empty default
          this.context.client.readThreadSkillDefaults(activeThreadId).catch(
            recordBestEffortFailureOrNullHandler("local-api.readThreadSkillDefaults"),
          ),
          // error-policy: best-effort optional thread plugin grants fall back to the authoritative empty default
          this.context.client.readThreadPluginGrants(activeThreadId).catch(
            recordBestEffortFailureOrNullHandler("local-api.readThreadPluginGrants"),
          ),
        ]);
      }
      if (!this.isHydrationCurrent(generation)) return;
      const integrationBase = integrationEpochChanged || replaceIncrementalState
        ? invalidatedIntegrationState()
        : this.context.store.getState();
      const skillReadIsCurrent =
        activeThreadId !== null
        && skillReadToken !== null
        && integration.acceptThreadSkillRead(activeThreadId, skillReadToken);
      const pluginReadIsCurrent =
        activeThreadId !== null
        && pluginReadToken !== null
        && integration.acceptThreadPluginRead(activeThreadId, pluginReadToken);
      const interactionsById = Object.fromEntries(
        interactions.data.map((interaction) => [interaction.id, interaction]),
      );
      const partialFailure = capabilityHydration.failure;
      if (replaceIncrementalState && !mutationAuthorityChanged) {
        researchRepository.hardReset();
        transferStation?.hardReset();
        meeting.hardReset();
      }
      threads.clearCompletedInteractions();
      this.context.store.setState((state) => {
        const commitAuthorityChanged =
          serviceChanged
          || accountChanged
          || state.serviceInstanceId !== bootstrap.serviceInstanceId
          || accountAuthorityIdentity(state.account)
            !== accountAuthorityIdentity(snapshot.account);
        const committedThreads = projectThreadList(
          threadList.data,
          currentAuthorityThreads(
            state,
            commitAuthorityChanged || replaceIncrementalState,
          ),
          !replaceIncrementalState
            && state.activeThreadId !== activeThreadAtHydrateStart
            ? state.activeThreadId
            : null,
          currentAuthorityThreads(state, commitAuthorityChanged),
        );
        if (authoritativeActiveThread) {
          committedThreads[authoritativeActiveThread.id] = preserveThreadOrigin(committedThreads[authoritativeActiveThread.id], authoritativeActiveThread);
        }
        if (authoritativeMeetingJobThread && !commitAuthorityChanged) {
          committedThreads[authoritativeMeetingJobThread.id] = preserveThreadOrigin(committedThreads[authoritativeMeetingJobThread.id], authoritativeMeetingJobThread);
        }
        // Starts and opens can finish after the list snapshot, before activation. Preserve
        // only those new entries; pre-existing threads omitted by the list stay removed.
        const concurrentThreadIds = commitAuthorityChanged ? [] : state.threadOrder.filter(
          (threadId) => !initialState.threads[threadId]
            && state.threads[threadId]
            && !committedThreads[threadId],
        );
        for (const threadId of concurrentThreadIds) {
          committedThreads[threadId] = state.threads[threadId];
        }
        const committedActiveThreadId =
          !commitAuthorityChanged
            && state.activeThreadId
            && committedThreads[state.activeThreadId]
            ? state.activeThreadId
            : null;
        const publishFailure = state.failure === failureBaseline
          && partialFailure !== null;
        if (publishFailure) this.#publishedHydrateFailure = partialFailure;
        return {
        rootState: snapshot.state,
        revision: snapshot.revision,
        account: snapshot.account,
        accountUsage: commitAuthorityChanged ? null : state.accountUsage,
        capabilities: capabilityHydration.capabilities.data,
        integration: {
          ...integrationBase.integration,
          threadSkillDefaults:
            skillDefaults && skillReadIsCurrent
              ? {
                  ...integrationBase.integration.threadSkillDefaults,
                  [skillDefaults.threadId]: skillDefaults,
                }
              : integrationBase.integration.threadSkillDefaults,
          threadPluginGrants:
            pluginGrants && pluginReadIsCurrent
              ? {
                  ...integrationBase.integration.threadPluginGrants,
                  [pluginGrants.threadId]: pluginGrants,
                }
              : integrationBase.integration.threadPluginGrants,
          refreshing: false,
        },
        threads: committedThreads,
        threadOrder: [...concurrentThreadIds, ...(committedActiveThreadId
          && !threadIds.includes(committedActiveThreadId)
          && !concurrentThreadIds.includes(committedActiveThreadId)
          ? [committedActiveThreadId, ...threadIds]
          : threadIds)],
        threadMetadata: metadata
          ? {
              ...(commitAuthorityChanged ? {} : state.threadMetadata),
              ...Object.fromEntries(
                metadata.data.map((item) => [item.threadId, item]),
              ),
            }
          : commitAuthorityChanged ? {} : state.threadMetadata,
        threadHistoryByThread: authoritativeActivePage
          ? {
              ...(commitAuthorityChanged || replaceIncrementalState
                ? {}
                : state.threadHistoryByThread),
              [authoritativeActivePage.thread.id]: historyStatus(authoritativeActivePage),
            }
          : commitAuthorityChanged || replaceIncrementalState
            ? {}
            : state.threadHistoryByThread,
        archivedThreads: commitAuthorityChanged
          ? {}
          : omitThreads(state.archivedThreads, committedThreads),
        archivedThreadOrder: commitAuthorityChanged
          ? []
          : state.archivedThreadOrder.filter((id) => !(id in committedThreads)),
        archivedThreadsFailure: commitAuthorityChanged
          ? null
          : state.archivedThreadsFailure,
        activeThreadId: committedActiveThreadId,
        interactions: interactionsById,
        ...(replaceIncrementalState
          ? {
              compactingThreadIds: {},
              contextUsageByThread: {},
            }
          : {}),
        ...(meetingTranscription ? { meetingTranscription } : {}),
        historyRerunBySource: {},
        autoCompactSettings,
        settings: appearanceApplied && (replaceIncrementalState
          || state.settings === settingsBaseline
          || (state.settings?.revision ?? 0) < settingsResource.revision
        ) ? settingsResource
          : state.settings,
        savingSettings: state.savingSettings === savingSettingsBaseline
          ? false
          : state.savingSettings,
        settingsFailure: state.settingsFailure === settingsFailureBaseline
          ? null
          : state.settingsFailure,
        ...(replaceIncrementalState
          ? {
               automations: {},
               automationOrder: [],
               automationDefinitionsHasMore: false,
               automationDefinitionsCapped: false,
               automationRunsByDefinition: {},
               automationRunsHasMoreByDefinition: {},
              automationRefreshing: false,
              automationMutationById: {},
              automationFailure: null,
            }
          : {}),
        refreshingRuntimeDiagnostics: false,
        ...(serviceChanged || accountChanged
          ? {
              runtimeDiagnostics: null,
              runtimeDiagnosticsFailure: null,
            }
          : {}),
        serviceInstanceId: bootstrap.serviceInstanceId,
        lastSequence: replaceIncrementalState
          ? state.lastSequence
          : commitSequence,
        resyncRequired: replaceIncrementalState
          ? state.resyncRequired
          : false,
        ...(publishFailure ? { failure: partialFailure } : {}),
        };
      });
      if (replaceIncrementalState) {
        await Promise.all([
          workspace.hydrateWorkspace(generation),
          meeting.acceptUpdated(),
        ]);
        if (!this.isHydrationCurrent(generation)) return;
        this.context.store.setState({
          lastSequence: commitSequence,
          resyncRequired: false,
        });
      } else {
        await workspace.hydrateWorkspace(generation);
      }
      if (this.isHydrationCurrent(generation)) {
        workspace.requestCachedFileRefresh();
        // Catalogs and usage are display projections. Their owners reject stale reads and
        // publish local failures; they do not participate in authoritative event recovery.
        void integration.refreshIntegrations().catch(recordFailureHandler("integration.refreshIntegrations"));
        void settings.refreshCatalog();
        if (!replaceIncrementalState) {
          void meeting.acceptUpdated().catch(recordFailureHandler("meeting.acceptUpdated"));
        }
      }
    } catch (error) {
      if (!this.isHydrationCurrent(generation)) return;
      const failure = toCommandFailure(error, {
        code: "runtime_request_failed",
        message: "Cata Local Backend could not hydrate the workspace.",
        action: "Wait for Cata Local Backend to reconnect, then retry.",
      });
      this.context.store.setState((state) => {
        const publishFailure = state.failure === failureBaseline
          || state.failure === this.#publishedHydrateFailure;
        if (publishFailure) this.#publishedHydrateFailure = failure;
        return {
          rootState: "degraded",
          integrationsRefreshing: false,
          ...(publishFailure ? { failure } : {}),
        };
      });
      throw error;
    } finally {
      this.#activeHydrations.delete(generation);
    }
  }

  #clearHydrateFailure(): void {
    if (
      this.#publishedHydrateFailure
      && this.context.store.getState().failure === this.#publishedHydrateFailure
    ) {
      this.context.store.setState({ failure: null });
    }
    this.#publishedHydrateFailure = null;
  }
}

function clearCatalogResources(): Pick<
  WorkbenchState,
  | "providerCatalog"
  | "credentials"
  | "catalogStatus"
  | "catalogFailure"
  | "selectedModelId"
> {
  return {
    providerCatalog: null,
    credentials: [],
    catalogStatus: "idle",
    catalogFailure: null,
    selectedModelId: null,
  };
}

function clearAutomationState(): Pick<WorkbenchState, "automation"> {
  return { automation: initialAutomationSlice };
}

function unavailableAccountUsage(): AccountUsageResource {
  return {
    rateLimits: { status: "unavailable" },
    tokenUsage: { status: "unavailable" },
    points: { status: "unavailable" },
  };
}

function historyStatus(page: ThreadHistoryPageResource) {
  return {
    nextCursor: page.nextCursor,
    activeTurnId: page.activeTurnId,
    loadingOlder: false,
    failure: null,
  };
}

/**
 * The thread a still-running meeting job streams into, if the meeting workbench is showing one.
 *
 * A completed job no longer renders a timeline, so its thread does not need to survive a replacing
 * hydrate — only a job the user is currently watching does.
 */
function runningMeetingJobThreadId(state: WorkbenchState): string | null {
  const job = state.meeting.selected?.activeJob;
  if (!job || job.state === "completed") return null;
  return job.threadId ?? null;
}

function currentAuthorityThreads(
  state: WorkbenchState,
  authorityChanged: boolean,
): WorkbenchState["threads"] {
  return authorityChanged ? {} : state.threads;
}

function projectThreadList(
  listed: ThreadSummaryResource[],
  loaded: WorkbenchState["threads"],
  preserveThreadId: string | null = null,
  knownOrigins: WorkbenchState["threads"] = loaded,
): WorkbenchState["threads"] {
  const projected = Object.fromEntries(listed.map((thread) => {
    thread = preserveThreadOrigin(knownOrigins[thread.id], thread);
    const previous = loaded[thread.id];
    return [
      thread.id,
      previous
        ? { ...previous, ...thread, turns: previous.turns }
        : { ...thread, turns: [] },
    ] as const;
  }));
  if (preserveThreadId && loaded[preserveThreadId] && !projected[preserveThreadId]) {
    projected[preserveThreadId] = loaded[preserveThreadId];
  }
  return projected;
}

function omitThreads(
  threads: WorkbenchState["archivedThreads"],
  excluded: WorkbenchState["threads"],
): WorkbenchState["archivedThreads"] {
  return Object.fromEntries(
    Object.entries(threads).filter(([id]) => !(id in excluded)),
  );
}

function isOlderOrConflictingAuthority(
  current: AccountSnapshot,
  incoming: AccountSnapshot,
): boolean {
  if (current.accountEpoch === undefined || incoming.accountEpoch === undefined) {
    return false;
  }
  if (incoming.accountEpoch !== current.accountEpoch) {
    return incoming.accountEpoch < current.accountEpoch;
  }
  return current.authenticated !== incoming.authenticated
    || current.access !== incoming.access
    || (current.accountId ?? current.user?.id ?? null)
      !== (incoming.accountId ?? incoming.user?.id ?? null)
    || current.authoritySource !== incoming.authoritySource;
}
