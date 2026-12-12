import type {
  AutomationDefinition,
  AutomationDefinitionPageResource,
  AutomationDraft,
  AutomationMutationRecovery,
  AutomationRun,
  AutomationRunPageResource,
  EventEnvelope,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import { initialAutomationSlice, type WorkbenchState } from "../workbench-store";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { opaqueMutationIntent } from "./mutation-intent";
import { recordFailureHandler } from "../../platform/error-diagnostics";

const MAX_CREATED_DEFINITION_PINS = 50;

export class AutomationCommands {
  #authorityEpoch: object = {};
  #generation = 0;
  readonly #historyReadGenerations = new Map<string, number>();
  #definitionPages: AutomationDefinitionPageResource[] = [];
  #definitionsCapped = false;
  readonly #definitionPins = new Map<string, AutomationDefinition>();
  readonly #createdPinIds = new Set<string>();
  readonly #mutationPinIds = new Set<string>();
  readonly #recoveryPinIds = new Set<string>();
  readonly #runPages = new Map<string, RetainedRunPage[]>();
  #runPageLru: RetainedRunPage[] = [];
  #selectedAutomationId: string | null = null;
  readonly #mutationOwners = new Map<string, object>();
  readonly #publishedFailures = new Map<string, AppFailure>();

  constructor(private readonly context: CommandContext) {}

  /** Update automation slice fields without spreading boilerplate at every call site. */
  #updateSlice(patch: Partial<WorkbenchState["automation"]>): void {
    this.context.store.setState((s) => ({
      automation: { ...s.automation, ...patch },
    }));
  }

  async refreshAutomations(): Promise<AutomationDefinition[]> {
    const generation = ++this.#generation;
    const epoch = this.context.store.getState();
    if (epoch.account.access !== "active") {
      this.#definitionPages = [];
      this.#definitionsCapped = false;
      this.#definitionPins.clear();
      this.#createdPinIds.clear();
      this.#mutationPinIds.clear();
      this.#recoveryPinIds.clear();
      this.#runPages.clear();
      this.#runPageLru = [];
      this.#selectedAutomationId = null;
      this.context.store.setState(clearAutomationState());
      return [];
    }
    const identity = accountIdentity(epoch);
    const serviceInstanceId = epoch.serviceInstanceId;
    this.#clearFailure("refresh");
    this.#updateSlice({ refreshing: true });
    try {
      const recoveries = await this.context.client
        .listAutomationMutationRecoveries();
      const page = await this.context.client.listAutomationPage(undefined, 50);
      const resource = page.data;
      if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) {
        return resource;
      }
      const selectedId = this.#selectedAutomationId;
      let selectedDefinition = selectedId
        ? page.data.find((item) => item.id === selectedId)
        : undefined;
      let selectedDeleted = false;
      if (!selectedDefinition && selectedId) {
        try {
          const selected = await this.context.client.readAutomation(selectedId);
          if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) return resource;
          if (selected.id !== selectedId) throw LocalApiError.contract();
          selectedDefinition = selected;
        } catch (error) {
          if (error instanceof LocalApiError && error.status === 404) {
            selectedDeleted = true;
          } else {
            throw error;
          }
        }
      }
      const recoveredDefinitions = new Map<string, AutomationDefinition>();
      const recoveredDeletes = new Set<string>();
      for (const recovery of recoveries.data) {
        try {
          const definition = await this.context.client.readAutomation(recovery.automationId);
          if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) return resource;
          if (recovery.operation === "delete") throw LocalApiError.contract();
          if (definition.id !== recovery.automationId) throw LocalApiError.contract();
          recoveredDefinitions.set(recovery.automationId, definition);
        } catch (error) {
          if (recovery.operation === "delete"
            && error instanceof LocalApiError
            && error.status === 404) {
            recoveredDeletes.add(recovery.automationId);
            continue;
          }
          throw error;
        }
      }
      if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) return resource;
      this.#definitionPages = [{
        ...page,
        data: page.data.filter((item) => !recoveredDeletes.has(item.id)),
      }];
      this.#definitionsCapped = false;
      this.#createdPinIds.clear();
      this.#recoveryPinIds.clear();
      if (this.#selectedAutomationId === selectedId) {
        if (selectedDefinition) this.#definitionPins.set(selectedDefinition.id, selectedDefinition);
        else if (selectedDeleted && selectedId) {
          this.#definitionPins.delete(selectedId);
          this.#selectedAutomationId = null;
        }
      }
      for (const [id, recovered] of recoveredDefinitions) {
        this.#definitionPins.set(id, recovered);
        this.#recoveryPinIds.add(id);
      }
      this.#releaseUnownedDefinitionPins();
      this.#projectDefinitions({ refreshing: false });
      for (const recovery of recoveries.data) {
        if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) {
          return resource;
        }
        if (this.#hasInFlightMutationForRecovery(recovery)) continue;
        await this.context.client.acknowledgeAutomationMutationRecovery(
          recovery.recoveryId,
          this.context.requestId("automation-recovery-ack"),
        );
        if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) {
          return resource;
        }
        if (this.#hasInFlightMutationForRecovery(recovery)) continue;
        this.context.mutations.reconcileIntentFamily(
          recovery.operation === "create"
            ? "automation:new"
            : `automation:${recovery.automationId}`,
        );
        this.#recoveryPinIds.delete(recovery.automationId);
      }
      this.#releaseUnownedDefinitionPins();
      this.#projectDefinitions();
      this.#clearFailure("refresh");
      return resource;
    } catch (error) {
      if (this.#isCurrentEpoch(generation, identity, serviceInstanceId)) {
        this.#updateSlice({ refreshing: false });
        this.#publishFailure("refresh", error);
      }
      throw error;
    }
  }

  async loadMoreAutomations(): Promise<AutomationDefinition[]> {
    const cursor = this.#definitionPages.at(-1)?.nextCursor;
    if (!cursor) return [];
    const generation = ++this.#generation;
    const before = this.context.store.getState();
    const identity = accountIdentity(before);
    const serviceInstanceId = before.serviceInstanceId;
    this.#updateSlice({ refreshing: true });
    try {
      const page = await this.context.client.listAutomationPage(cursor, 50);
      if (!this.#isCurrentEpoch(generation, identity, serviceInstanceId)) return page.data;
      if (page.nextCursor === cursor) throw LocalApiError.contract();
      this.#definitionPages.push(page);
      if (this.#definitionPages.length > 5) {
        this.#definitionPages.shift();
        this.#definitionsCapped = true;
      }
      this.#releaseUnownedDefinitionPins();
      this.#projectDefinitions({ refreshing: false });
      this.#clearFailure("refresh");
      return page.data;
    } catch (error) {
      if (this.#isCurrentEpoch(generation, identity, serviceInstanceId)) {
        this.#updateSlice({ refreshing: false });
        this.#publishFailure("refresh", error);
      }
      throw error;
    }
  }

  async createAutomation(
    draft: AutomationDraft,
  ): Promise<AutomationDefinition> {
    const { value: definition } = await this.#mutation(
      "new",
      "create",
      (requestId) => this.context.client.createAutomation(draft, requestId),
      opaqueMutationIntent(draft),
      (value) => {
        this.#upsertDefinition(value, true);
        this.setAutomationDraft("new", null);
      },
    );
    return definition;
  }

  async updateAutomation(
    automationId: string,
    expectedRevision: number,
    draft: AutomationDraft,
  ): Promise<AutomationDefinition> {
    const { value: definition } = await this.#mutation(
      automationId,
      "update",
      (requestId) => this.context.client.updateAutomation(
        automationId,
        { expectedRevision, draft },
        requestId,
      ),
      opaqueMutationIntent([expectedRevision, draft]),
      (value) => {
        this.#upsertDefinition(value);
        this.setAutomationDraft(automationId, null);
      },
    );
    return definition;
  }

  async deleteAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<void> {
    await this.#mutation(
      automationId,
      "delete",
      (requestId) => this.context.client.deleteAutomation(
        automationId,
        { expectedRevision },
        requestId,
      ),
      String(expectedRevision),
      () => this.#removeDefinition(automationId),
    );
  }

  async pauseAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<AutomationDefinition> {
    const { value: definition } = await this.#mutation(
      automationId,
      "pause",
      (requestId) => this.context.client.pauseAutomation(
        automationId,
        { expectedRevision },
        requestId,
      ),
      String(expectedRevision),
      (value) => this.#upsertDefinition(value),
    );
    return definition;
  }

  async resumeAutomation(
    automationId: string,
    expectedRevision: number,
  ): Promise<AutomationDefinition> {
    const { value: definition } = await this.#mutation(
      automationId,
      "resume",
      (requestId) => this.context.client.resumeAutomation(
        automationId,
        { expectedRevision },
        requestId,
      ),
      String(expectedRevision),
      (value) => this.#upsertDefinition(value),
    );
    return definition;
  }

  async runAutomation(automationId: string): Promise<AutomationRun> {
    const { committed, value: run } = await this.#mutation(
      automationId,
      "run",
      (requestId) => this.context.client.runAutomation(automationId, requestId),
      "run",
    );
    if (committed) await this.#upsertRun(run, true);
    return run;
  }

  async cancelAutomation(
    runId: string,
    automationId: string,
  ): Promise<AutomationRun> {
    const { committed, value: run } = await this.#mutation(
      automationId,
      "cancel",
      (requestId) => this.context.client.cancelAutomation(runId, requestId),
      runId,
    );
    if (committed) await this.#upsertRun(run);
    return run;
  }

  async loadAutomationRuns(automationId: string): Promise<AutomationRun[]> {
    const generation =
      (this.#historyReadGenerations.get(automationId) ?? 0) + 1;
    this.#historyReadGenerations.set(automationId, generation);
    const before = this.context.store.getState();
    const authorityEpoch = this.#authorityEpoch;
    const identity = accountIdentity(before);
    const serviceInstanceId = before.serviceInstanceId;
    const failureScope = `runs:${automationId}`;
    this.#selectAutomation(automationId);
    this.#clearFailure(failureScope);
    try {
      const page = await this.context.client.listAutomationRunsPage(
        automationId,
        undefined,
        50,
      );
      assertRunPage(automationId, page);
      const resource = page.data;
      if (
        this.#isCurrentHistoryRead(
          automationId,
          generation,
          authorityEpoch,
          identity,
          serviceInstanceId,
        )
        && this.context.store.getState().automation.definitions[automationId]
      ) {
        this.#replaceRunPages(automationId, [page]);
        this.#projectRuns();
      }
      if (this.#isCurrentHistoryRead(
        automationId,
        generation,
        authorityEpoch,
        identity,
        serviceInstanceId,
      )) this.#clearFailure(failureScope);
      return resource;
    } catch (error) {
      if (this.#isCurrentHistoryRead(
        automationId,
        generation,
        authorityEpoch,
        identity,
        serviceInstanceId,
      )) this.#publishFailure(failureScope, error);
      throw error;
    }
  }

  async loadMoreAutomationRuns(automationId: string): Promise<AutomationRun[]> {
    const cursor = this.#runPages.get(automationId)?.at(-1)?.nextCursor;
    if (!cursor) return [];
    const generation = (this.#historyReadGenerations.get(automationId) ?? 0) + 1;
    this.#historyReadGenerations.set(automationId, generation);
    const before = this.context.store.getState();
    const authorityEpoch = this.#authorityEpoch;
    const identity = accountIdentity(before);
    const serviceInstanceId = before.serviceInstanceId;
    const page = await this.context.client.listAutomationRunsPage(automationId, cursor, 50);
    assertRunPage(automationId, page);
    if (page.nextCursor === cursor) throw LocalApiError.contract();
    if (this.#isCurrentHistoryRead(
      automationId,
      generation,
      authorityEpoch,
      identity,
      serviceInstanceId,
    )) {
      const pages = this.#runPages.get(automationId) ?? [];
      this.#replaceRunPages(automationId, [...pages, page].slice(-5));
      this.#projectRuns();
    }
    return page.data;
  }

  setAutomationDraft(
    automationId: string,
    draft: AutomationDraft | null,
  ): void {
    this.context.store.setState((state) => {
      const draftById = { ...state.automation.draftById };
      if (draft) draftById[automationId] = draft;
      else delete draftById[automationId];
      return { automation: { ...state.automation, draftById } };
    });
  }

  invalidate(): void {
    this.#authorityEpoch = {};
    this.#generation += 1;
    this.#historyReadGenerations.clear();
    this.#definitionPages = [];
    this.#definitionsCapped = false;
    this.#definitionPins.clear();
    this.#createdPinIds.clear();
    this.#mutationPinIds.clear();
    this.#recoveryPinIds.clear();
    this.#runPages.clear();
    this.#runPageLru = [];
    this.#selectedAutomationId = null;
    this.#mutationOwners.clear();
    const automationFailure = this.context.store.getState().automation.failure;
    if (
      automationFailure
      && [...this.#publishedFailures.values()].includes(automationFailure)
    ) this.#updateSlice({ failure: null });
    this.#publishedFailures.clear();
    this.#updateSlice({
      definitionsCapped: false,
      definitionsHasMore: false,
      mutationById: {},
      refreshing: false,
      runsHasMoreByDefinition: {},
    });
  }

  acceptAppliedEvents(events: EventEnvelope[]): void {
    if (events.some((event) => event.kind === "automation.updated")) {
      void this.refreshAutomations().catch(recordFailureHandler("automations.refresh"));
    }
    for (const event of events) {
      if (event.kind === "automation.run.updated") {
        void this.#acceptRunUpdated(event).catch(
          recordFailureHandler("automations.runUpdated"),
        );
      }
    }
  }

  async #mutation<T>(
    automationId: string,
    operation: WorkbenchState["automation"]["mutationById"][string],
    execute: (requestId: string) => Promise<T>,
    intent: string,
    projectDefinition?: (value: T) => void,
  ): Promise<{ committed: boolean; value: T }> {
    if (this.#mutationOwners.has(automationId)) {
      throw new LocalApiError(409, {
        code: "request_in_flight",
        message: "An Automation mutation is already in flight.",
        action: "Wait for the current Automation operation to finish.",
      });
    }
    const owner = {};
    const authorityEpoch = this.#authorityEpoch;
    const epoch = this.context.store.getState();
    const identity = accountIdentity(epoch);
    const serviceInstanceId = epoch.serviceInstanceId;
    const failureScope = `mutation:${automationId}`;
    this.#mutationOwners.set(automationId, owner);
    const pinned = this.context.store.getState().automation.definitions[automationId];
    if (pinned) {
      if (this.#definitionPages.length === 0) {
        const state = this.context.store.getState();
        const data = uniqueById([
          ...state.automation.order.flatMap((id: string) => state.automation.definitions[id] ?? []),
          ...Object.values(state.automation.definitions),
        ]).sort(compareNewestFirst);
        this.#definitionPages = [{
          representation: "page.v1",
          data,
          nextCursor: null,
        }];
      }
      this.#definitionPins.set(automationId, pinned);
      this.#mutationPinIds.add(automationId);
    }
    this.#clearFailure(failureScope);
    this.context.store.setState((state) => ({
      automation: {
        ...state.automation,
        mutationById: { ...state.automation.mutationById, [automationId]: operation },
      },
    }));
    try {
      const value = await this.context.mutations.intentMutation({
        family: `automation:${automationId}`,
        intent: `${operation}:${intent}`,
        prefix: `automation-${operation}`,
        operation: async (requestId) => {
          const value = await execute(requestId);
          if (
            projectDefinition
            && this.#isCurrentMutation(
              automationId,
              owner,
              authorityEpoch,
              identity,
              serviceInstanceId,
            )
          ) {
            projectDefinition(value);
            await this.context.client
              .acknowledgeAutomationMutationDelivery(requestId);
          }
          return value;
        },
        publishError: false,
        canCommit: () => this.#isCurrentMutation(
          automationId,
          owner,
          authorityEpoch,
          identity,
          serviceInstanceId,
        ),
      });
      const committed = this.#isCurrentMutation(
        automationId,
        owner,
        authorityEpoch,
        identity,
        serviceInstanceId,
      );
      if (committed) {
        this.#clearFailure(failureScope);
      }
      return { committed, value };
    } catch (error) {
      const current = this.#isCurrentMutation(
        automationId,
        owner,
        authorityEpoch,
        identity,
        serviceInstanceId,
      );
      if (current) {
        this.#publishFailure(failureScope, error);
      }
      if (
        current
        &&
        error instanceof LocalApiError
        && error.code === "automation_revision_conflict"
      ) {
        await this.refreshAutomations().catch(recordFailureHandler("automations.refresh"));
      }
      throw error;
    } finally {
      if (this.#mutationOwners.get(automationId) === owner) {
        this.#mutationOwners.delete(automationId);
        this.#mutationPinIds.delete(automationId);
        this.#releaseUnownedDefinitionPins();
        this.#projectDefinitions();
        this.context.store.setState((state) => {
          const mutationById = { ...state.automation.mutationById };
          delete mutationById[automationId];
          return { automation: { ...state.automation, mutationById } };
        });
      }
    }
  }

  #upsertDefinition(definition: AutomationDefinition, created = false): void {
    let retained = false;
    for (const page of this.#definitionPages) {
      const index = page.data.findIndex((item) => item.id === definition.id);
      if (index >= 0) {
        page.data[index] = definition;
        retained = true;
      }
    }
    if (!retained && this.#definitionPages.length === 0) {
      this.#definitionPages = [{
        representation: "page.v1",
        data: [definition],
        nextCursor: null,
      }];
    }
    this.#definitionPins.set(definition.id, definition);
    if (created) {
      this.#createdPinIds.add(definition.id);
      this.#trimCreatedPins();
    }
    this.#projectDefinitions();
  }

  #removeDefinition(automationId: string): void {
    this.context.store.setState((state) => {
      const definitions = { ...state.automation.definitions };
      const runsByDefinition = { ...state.automation.runsByDefinition };
      delete definitions[automationId];
      delete runsByDefinition[automationId];
      this.#definitionPins.delete(automationId);
      this.#createdPinIds.delete(automationId);
      this.#mutationPinIds.delete(automationId);
      this.#recoveryPinIds.delete(automationId);
      this.#definitionPages = this.#definitionPages.map((page) => ({
        ...page,
        data: page.data.filter((definition) => definition.id !== automationId),
      }));
      this.#runPages.delete(automationId);
      this.#runPageLru = this.#runPageLru.filter((page) => page.automationId !== automationId);
      if (this.#selectedAutomationId === automationId) this.#selectedAutomationId = null;
      return {
        automation: {
          ...state.automation,
          definitions,
          runsByDefinition,
          order: state.automation.order.filter((id) => id !== automationId),
        },
      };
    });
  }

  async #upsertRun(run: AutomationRun, reloadAmbiguousInsert = false): Promise<void> {
    const pages = this.#runPages.get(run.automationId);
    if (!pages?.length) return;
    const retained = pages.flatMap((page) => page.data);
    const existing = retained.some((item) => item.id === run.id);
    if (reloadAmbiguousInsert
      && !existing
      && pages.length >= 5
      && retained.length > 0
      && retained.length % 50 === 0
      && pages.every((page) => page.data.length === 50)) {
      await this.loadAutomationRuns(run.automationId);
      return;
    }
    const nextCursor = pages.at(-1)?.nextCursor ?? null;
    const runs = uniqueById([run, ...retained])
      .sort(compareNewestFirst);
    const repartitioned: AutomationRunPageResource[] = [];
    for (let index = 0; index < runs.length; index += 50) {
      repartitioned.push({
        representation: "page.v1",
        data: runs.slice(index, index + 50),
        nextCursor: null,
      });
    }
    if (repartitioned.length) repartitioned[repartitioned.length - 1].nextCursor = nextCursor;
    this.#replaceRunPages(run.automationId, repartitioned.slice(0, 5));
    this.#projectRuns();
  }

  async #acceptRunUpdated(event: EventEnvelope): Promise<void> {
    const payload = event.payload;
    if (!isRecord(payload)) return;
    const runId = payload.id;
    const automationId = payload.automationId;
    if (
      typeof runId !== "string"
      || typeof automationId !== "string"
      || automationId !== this.#selectedAutomationId
      || !this.#runPages.has(automationId)
    ) return;
    const authorityEpoch = this.#authorityEpoch;
    const before = this.context.store.getState();
    const identity = accountIdentity(before);
    const serviceInstanceId = before.serviceInstanceId;
    const run = await this.context.client.readAutomationRun(runId);
    if (
      authorityEpoch !== this.#authorityEpoch
      || identity !== accountIdentity(this.context.store.getState())
      || serviceInstanceId !== this.context.store.getState().serviceInstanceId
      || automationId !== this.#selectedAutomationId
      || run.automationId !== automationId
    ) return;
    await this.#upsertRun(run, true);
  }

  #replaceRunPages(automationId: string, resources: AutomationRunPageResource[]): void {
    const previous = this.#runPages.get(automationId) ?? [];
    this.#runPageLru = this.#runPageLru.filter((page) => !previous.includes(page));
    const pages = resources.map((page) => ({ ...page, automationId }));
    this.#runPages.set(automationId, pages);
    this.#runPageLru.push(...pages);
    while (this.#runPageLru.length > 10) {
      const candidate = this.#runPageLru.shift()!;
      const retained = this.#runPages.get(candidate.automationId);
      if (!retained) continue;
      const remaining = retained.filter((page) => page !== candidate);
      if (remaining.length) this.#runPages.set(candidate.automationId, remaining);
      else this.#runPages.delete(candidate.automationId);
    }
  }

  #selectAutomation(automationId: string): void {
    const previous = this.#selectedAutomationId;
    this.#selectedAutomationId = automationId;
    const definition = this.context.store.getState().automation.definitions[automationId];
    if (definition) this.#definitionPins.set(automationId, definition);
    if (previous !== automationId) {
      this.#releaseUnownedDefinitionPins();
      this.#projectDefinitions();
    }
  }

  #releaseUnownedDefinitionPins(): void {
    for (const id of this.#definitionPins.keys()) {
      if (id === this.#selectedAutomationId
        || this.#createdPinIds.has(id)
        || this.#mutationPinIds.has(id)
        || this.#recoveryPinIds.has(id)) continue;
      this.#definitionPins.delete(id);
    }
  }

  #trimCreatedPins(): void {
    while (this.#createdPinIds.size > MAX_CREATED_DEFINITION_PINS) {
      const ordered = [...this.#createdPinIds];
      const candidate = ordered.find((id) =>
        id !== this.#selectedAutomationId
        && !this.#mutationPinIds.has(id)
        && !this.#recoveryPinIds.has(id)
      ) ?? ordered[0];
      if (!candidate) return;
      this.#createdPinIds.delete(candidate);
      if (candidate !== this.#selectedAutomationId
        && !this.#mutationPinIds.has(candidate)
        && !this.#recoveryPinIds.has(candidate)) {
        this.#definitionPins.delete(candidate);
      }
    }
  }

  #projectDefinitions(extra: Partial<WorkbenchState["automation"]> = {}): void {
    const ordered = uniqueById([
      ...this.#definitionPages.flatMap((page) => page.data),
      ...this.#definitionPins.values(),
    ]).sort(compareNewestFirst);
    this.#updateSlice({
      definitions: Object.fromEntries(ordered.map((item) => [item.id, item])),
      order: ordered.map((item) => item.id),
      definitionsHasMore: Boolean(this.#definitionPages.at(-1)?.nextCursor),
      definitionsCapped: this.#definitionsCapped,
      ...extra,
    });
  }

  #projectRuns(): void {
    const runsByDefinition: Record<string, AutomationRun[]> = {};
    const runsHasMoreByDefinition: Record<string, boolean> = {};
    for (const [automationId, pages] of this.#runPages) {
      runsByDefinition[automationId] = uniqueById(
        pages.flatMap((page) => page.data),
      ).sort(compareNewestFirst);
      runsHasMoreByDefinition[automationId] = Boolean(pages.at(-1)?.nextCursor);
    }
    this.#updateSlice({ runsByDefinition, runsHasMoreByDefinition });
  }

  #isCurrentEpoch(
    generation: number,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    const current = this.context.store.getState();
    return generation === this.#generation
      && identity === accountIdentity(current)
      && current.account.access === "active"
      && serviceInstanceId === current.serviceInstanceId;
  }

  #isCurrentMutation(
    automationId: string,
    owner: object,
    authorityEpoch: object,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    return this.#mutationOwners.get(automationId) === owner
      && this.#authorityEpoch === authorityEpoch
      && identity === accountIdentity(this.context.store.getState())
      && this.context.store.getState().account.access === "active"
      && serviceInstanceId === this.context.store.getState().serviceInstanceId;
  }

  #hasInFlightMutationForRecovery(
    recovery: AutomationMutationRecovery,
  ): boolean {
    return this.#mutationOwners.has(
      recovery.operation === "create" ? "new" : recovery.automationId,
    );
  }

  #isCurrentHistoryRead(
    automationId: string,
    generation: number,
    authorityEpoch: object,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    const current = this.context.store.getState();
    return this.#historyReadGenerations.get(automationId) === generation
      && this.#authorityEpoch === authorityEpoch
      && identity === accountIdentity(current)
      && current.account.access === "active"
      && serviceInstanceId === current.serviceInstanceId;
  }

  #publishFailure(scope: string, error: unknown): void {
    const failure = presentAutomationFailure(toCommandFailure(error, {
      code: "automation_request_failed",
      message: "The Automation operation could not be completed.",
      action: "Refresh Automations and retry.",
    }));
    this.#publishedFailures.set(scope, failure);
    this.#updateSlice({ failure });
  }

  #clearFailure(scope: string): void {
    const published = this.#publishedFailures.get(scope);
    if (
      published
      && this.context.store.getState().automation.failure === published
    ) {
      this.#updateSlice({ failure: null });
    }
    this.#publishedFailures.delete(scope);
  }
}

function presentAutomationFailure(failure: AppFailure): AppFailure {
  if (failure.code !== "automation_unavailable") return failure;
  return {
    ...failure,
    message: "自动化功能暂时不可用。",
    action: "请重启 Cata；服务恢复后，刷新自动化并重试。",
  };
}

function clearAutomationState(): Pick<WorkbenchState, "automation"> {
  return { automation: initialAutomationSlice };
}

function accountIdentity(
  state: Pick<WorkbenchState, "account">,
): string {
  const account = state.account;
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

interface RetainedRunPage extends AutomationRunPageResource {
  automationId: string;
}

function assertRunPage(
  automationId: string,
  page: AutomationRunPageResource,
): void {
  if (page.data.some((run) => run.automationId !== automationId)) {
    throw LocalApiError.contract();
  }
}

function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function compareNewestFirst<T extends { createdAtMs: number; id: string }>(a: T, b: T): number {
  return b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
