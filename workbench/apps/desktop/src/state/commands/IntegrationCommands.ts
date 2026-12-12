import type { TaskDataSourceSelection } from "../../local-backend/contracts/data-sources";
import type {
  EventEnvelope,
  IntegrationCatalogResource,
  IntegrationMcpResource,
  McpOauthStartResource,
  McpServerUpsertRequest,
  PluginGrantResource,
  SkillReference,
  ThreadPluginGrantsResource,
  ThreadSkillDefaultsResource,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  initialIntegrationSlice,
  invalidatedIntegrationState,
  type WorkbenchState,
} from "../workbench-store";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { integrationUpdateTarget } from "./integration-update-target";
import {
  recordFailure,
  recordFailureHandler,
} from "../../platform/error-diagnostics";

export interface IntegrationAuthorityReadToken {
  readonly generation: number;
  readonly authorityVersion: number;
}

export class IntegrationCommands {
  #mutationAuthorityEpoch: object = {};
  #readAuthorityEpoch: object = {};
  #catalogRefreshGeneration = 0;
  #mcpRefreshGeneration = 0;
  #catalogAuthorityVersion = 0;
  #mcpAuthorityVersion = 0;
  readonly #pendingRefreshes = new Set<object>();
  readonly #threadSkillRefreshGenerations = new Map<string, number>();
  readonly #threadPluginRefreshGenerations = new Map<string, number>();
  readonly #threadSkillAuthorityVersions = new Map<string, number>();
  readonly #threadPluginAuthorityVersions = new Map<string, number>();
  readonly #pendingThreadRefreshes = new Map<string, Set<object>>();
  readonly #pendingMutations = new Map<string, object>();
  readonly #publishedFailures = new Map<string, AppFailure>();
  readonly #refreshFailureOwners = new Map<string, object>();
  #pendingMcpInventoryMutation: object | null = null;
  readonly #mutationIds = new Map<
    string,
    { fingerprint: string; requestId: string }
  >();

  constructor(private readonly context: CommandContext) {}

  #updateSlice(patch: Partial<WorkbenchState["integration"]>): void {
    this.context.store.setState((s) => ({
      integration: { ...s.integration, ...patch },
    }));
  }

  async readTaskDataSources(threadId: string) {
    const epoch = this.#captureReadEpoch(this.context.store.getState());
    if (!this.context.client.readTaskDataSources)
      throw new Error("Task data sources unavailable");
    const result = await this.context.client.readTaskDataSources(threadId);
    if (!this.#isCurrentEpoch(epoch)) throw new Error("Account changed");
    return result;
  }
  async writeTaskDataSources(
    threadId: string,
    revision: number,
    selection: TaskDataSourceSelection,
    requestId: string,
  ) {
    const epoch = this.#captureMutationEpoch(this.context.store.getState());
    if (!this.context.client.writeTaskDataSources)
      throw new Error("Task data sources unavailable");
    const result = await this.context.client.writeTaskDataSources(
      threadId,
      revision,
      selection,
      requestId,
    );
    if (!this.#isCurrentEpoch(epoch)) throw new Error("Account changed");
    return result;
  }
  async refreshIntegrations(): Promise<void> {
    await this.#refreshResources(["catalog", "mcp"]);
  }

  async refreshThreadIntegrations(threadId: string): Promise<void> {
    await this.#refreshThreadResources(threadId, ["skills", "plugins"]);
  }

  installPlugin(pluginId: string): Promise<IntegrationCatalogResource> {
    return this.#catalogMutation(
      `plugin:${pluginId}`,
      "plugin-install",
      "install",
      (requestId) => this.context.client.installPlugin(pluginId, requestId),
    );
  }

  uninstallPlugin(pluginId: string): Promise<IntegrationCatalogResource> {
    return this.#catalogMutation(
      `plugin:${pluginId}`,
      "plugin-uninstall",
      "uninstall",
      (requestId) => this.context.client.uninstallPlugin(pluginId, requestId),
    );
  }

  setSkillEnabled(
    name: string,
    enabled: boolean,
  ): Promise<IntegrationCatalogResource> {
    return this.#catalogMutation(
      `skill:${name}`,
      "skill-enabled",
      JSON.stringify({ enabled }),
      (requestId) =>
        this.context.client.setSkillEnabled(name, enabled, requestId),
    );
  }

  upsertMcpServer(
    name: string,
    request: McpServerUpsertRequest,
  ): Promise<IntegrationMcpResource> {
    return this.#mcpMutation(
      `mcp:${name}`,
      "mcp-upsert",
      JSON.stringify(request),
      (requestId) =>
        this.context.client.upsertMcpServer(name, request, requestId),
    );
  }

  removeMcpServer(name: string): Promise<IntegrationMcpResource> {
    return this.#mcpMutation(
      `mcp:${name}`,
      "mcp-remove",
      "remove",
      (requestId) => this.context.client.removeMcpServer(name, requestId),
    );
  }

  startMcpOauth(name: string): Promise<McpOauthStartResource> {
    return this.#mcpInventoryMutation(
      `mcp:${name}`,
      "mcp-oauth",
      "oauth",
      (requestId) => this.context.client.startMcpOauth(name, requestId),
      () => undefined,
    );
  }

  reloadMcpServers(): Promise<IntegrationMcpResource> {
    return this.#mcpMutation("mcp:*", "mcp-reload", "reload", (requestId) =>
      this.context.client.reloadMcpServers(requestId),
    );
  }

  async updateThreadSkillDefaults(
    threadId: string,
    skills: SkillReference[],
  ): Promise<ThreadSkillDefaultsResource> {
    const current =
      this.context.store.getState().integration.threadSkillDefaults[threadId];
    if (!current) throw integrationStateUnavailable();
    let authorityVersion =
      this.#threadSkillAuthorityVersions.get(threadId) ?? 0;
    try {
      return await this.#mutation(
        `skillDefaults:${threadId}`,
        "skill-defaults",
        JSON.stringify({ expectedRevision: current.revision, skills }),
        (requestId) =>
          this.context.client.updateThreadSkillDefaults(
            threadId,
            { expectedRevision: current.revision, skills },
            requestId,
          ),
        (resource) => {
          if (
            authorityVersion !==
            (this.#threadSkillAuthorityVersions.get(threadId) ?? 0)
          )
            return;
          this.#advanceThreadSkillAuthority(threadId);
          this.context.store.setState((state) => ({
            integration: {
              ...state.integration,
              threadSkillDefaults: {
                ...state.integration.threadSkillDefaults,
                [threadId]: resource,
              },
            },
          }));
        },
        () => {
          this.#threadSkillRefreshGenerations.set(
            threadId,
            (this.#threadSkillRefreshGenerations.get(threadId) ?? 0) + 1,
          );
          authorityVersion =
            this.#threadSkillAuthorityVersions.get(threadId) ?? 0;
        },
      );
    } catch (error) {
      if (isIntegrationRevisionStale(error)) {
        await this.#refreshSkillDefaultsAfterConflict(threadId);
      }
      throw error;
    }
  }

  async updateThreadPluginGrants(
    threadId: string,
    grants: PluginGrantResource[],
  ): Promise<ThreadPluginGrantsResource> {
    const current =
      this.context.store.getState().integration.threadPluginGrants[threadId];
    if (!current) throw integrationStateUnavailable();
    let authorityVersion =
      this.#threadPluginAuthorityVersions.get(threadId) ?? 0;
    try {
      return await this.#mutation(
        `pluginGrants:${threadId}`,
        "plugin-grants",
        JSON.stringify({ expectedRevision: current.revision, grants }),
        (requestId) =>
          this.context.client.updateThreadPluginGrants(
            threadId,
            { expectedRevision: current.revision, grants },
            requestId,
          ),
        (resource) => {
          if (
            authorityVersion !==
            (this.#threadPluginAuthorityVersions.get(threadId) ?? 0)
          )
            return;
          this.#advanceThreadPluginAuthority(threadId);
          this.context.store.setState((state) => ({
            integration: {
              ...state.integration,
              threadPluginGrants: {
                ...state.integration.threadPluginGrants,
                [threadId]: resource,
              },
            },
          }));
        },
        () => {
          this.#threadPluginRefreshGenerations.set(
            threadId,
            (this.#threadPluginRefreshGenerations.get(threadId) ?? 0) + 1,
          );
          authorityVersion =
            this.#threadPluginAuthorityVersions.get(threadId) ?? 0;
        },
      );
    } catch (error) {
      if (isIntegrationRevisionStale(error)) {
        await this.#refreshPluginGrantsAfterConflict(threadId);
      }
      throw error;
    }
  }

  beginCatalogRead(): IntegrationAuthorityReadToken {
    return {
      generation: ++this.#catalogRefreshGeneration,
      authorityVersion: this.#catalogAuthorityVersion,
    };
  }

  acceptCatalogRead(token: IntegrationAuthorityReadToken): boolean {
    if (!this.#catalogReadIsCurrent(token)) return false;
    this.#catalogAuthorityVersion += 1;
    return true;
  }

  beginMcpRead(): IntegrationAuthorityReadToken {
    return {
      generation: ++this.#mcpRefreshGeneration,
      authorityVersion: this.#mcpAuthorityVersion,
    };
  }

  acceptMcpRead(token: IntegrationAuthorityReadToken): boolean {
    if (!this.#mcpReadIsCurrent(token)) return false;
    this.#mcpAuthorityVersion += 1;
    return true;
  }

  beginThreadSkillRead(threadId: string): IntegrationAuthorityReadToken {
    const generation =
      (this.#threadSkillRefreshGenerations.get(threadId) ?? 0) + 1;
    this.#threadSkillRefreshGenerations.set(threadId, generation);
    return {
      generation,
      authorityVersion: this.#threadSkillAuthorityVersions.get(threadId) ?? 0,
    };
  }

  acceptThreadSkillRead(
    threadId: string,
    token: IntegrationAuthorityReadToken,
  ): boolean {
    if (!this.#threadSkillReadIsCurrent(threadId, token)) return false;
    this.#advanceThreadSkillAuthority(threadId);
    return true;
  }

  beginThreadPluginRead(threadId: string): IntegrationAuthorityReadToken {
    const generation =
      (this.#threadPluginRefreshGenerations.get(threadId) ?? 0) + 1;
    this.#threadPluginRefreshGenerations.set(threadId, generation);
    return {
      generation,
      authorityVersion: this.#threadPluginAuthorityVersions.get(threadId) ?? 0,
    };
  }

  acceptThreadPluginRead(
    threadId: string,
    token: IntegrationAuthorityReadToken,
  ): boolean {
    if (!this.#threadPluginReadIsCurrent(threadId, token)) return false;
    this.#advanceThreadPluginAuthority(threadId);
    return true;
  }

  invalidateRequests(): void {
    this.#readAuthorityEpoch = {};
    this.#catalogRefreshGeneration += 1;
    this.#mcpRefreshGeneration += 1;
    this.#threadSkillRefreshGenerations.clear();
    this.#threadPluginRefreshGenerations.clear();
    this.#pendingRefreshes.clear();
    this.#pendingThreadRefreshes.clear();
    this.#updateSlice({ refreshing: false, threadRefreshing: {} });
  }

  invalidateEpoch(): void {
    this.invalidateRequests();
    this.#mutationAuthorityEpoch = {};
    this.#pendingMutations.clear();
    this.#pendingMcpInventoryMutation = null;
    this.#mutationIds.clear();
    this.#updateSlice({ mutations: {} });
    const failure = this.context.store.getState().integration.failure;
    if (failure && [...this.#publishedFailures.values()].includes(failure))
      this.#updateSlice({ failure: null });
    this.#publishedFailures.clear();
    this.#refreshFailureOwners.clear();
  }

  replaceHydrationFailure(
    resource: "catalog" | "mcp" | null,
    failure: AppFailure | null,
  ): void {
    this.#clearFailure("refresh:catalog");
    this.#clearFailure("refresh:mcp");
    if (resource && failure) {
      this.#publishedFailures.set(`refresh:${resource}`, failure);
      this.#updateSlice({ failure });
    }
  }

  acceptAppliedEvents(events: EventEnvelope[]): void {
    for (const event of events) {
      if (event.kind !== "integrations.updated") continue;
      this.#scheduleRefresh(event.payload);
    }
  }

  #catalogMutation(
    resourceKey: string,
    prefix: string,
    fingerprint: string,
    operation: (requestId: string) => Promise<IntegrationCatalogResource>,
  ): Promise<IntegrationCatalogResource> {
    let authorityVersion = this.#catalogAuthorityVersion;
    return this.#mutation(
      resourceKey,
      prefix,
      fingerprint,
      operation,
      (integrationCatalog) => {
        if (authorityVersion !== this.#catalogAuthorityVersion) return;
        this.#catalogAuthorityVersion += 1;
        this.#updateSlice({ catalog: integrationCatalog });
      },
      () => {
        this.#catalogRefreshGeneration += 1;
        authorityVersion = this.#catalogAuthorityVersion;
      },
    );
  }

  #mcpMutation(
    resourceKey: string,
    prefix: string,
    fingerprint: string,
    operation: (requestId: string) => Promise<IntegrationMcpResource>,
  ): Promise<IntegrationMcpResource> {
    let authorityVersion = this.#mcpAuthorityVersion;
    return this.#mcpInventoryMutation(
      resourceKey,
      prefix,
      fingerprint,
      operation,
      (integrationMcp) => {
        if (authorityVersion !== this.#mcpAuthorityVersion) return;
        this.#mcpAuthorityVersion += 1;
        this.#updateSlice({ mcp: integrationMcp });
      },
      () => {
        this.#mcpRefreshGeneration += 1;
        authorityVersion = this.#mcpAuthorityVersion;
      },
    );
  }

  #mcpInventoryMutation<T>(
    resourceKey: string,
    prefix: string,
    fingerprint: string,
    operation: (requestId: string) => Promise<T>,
    commit: (resource: T) => void,
    begin?: () => void,
  ): Promise<T> {
    if (this.#pendingMcpInventoryMutation) {
      return Promise.reject(integrationMutationInProgress());
    }
    const identity = {};
    this.#pendingMcpInventoryMutation = identity;
    return this.#mutation(
      resourceKey,
      prefix,
      fingerprint,
      operation,
      commit,
      begin,
    ).finally(() => {
      if (this.#pendingMcpInventoryMutation === identity) {
        this.#pendingMcpInventoryMutation = null;
      }
    });
  }

  async #mutation<T>(
    resourceKey: string,
    prefix: string,
    fingerprint: string,
    operation: (requestId: string) => Promise<T>,
    commit: (resource: T) => void,
    begin?: () => void,
  ): Promise<T> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      throw integrationStateUnavailable();
    if (this.#pendingMutations.has(resourceKey)) {
      throw integrationMutationInProgress();
    }
    begin?.();
    const epoch = this.#captureMutationEpoch(before);
    const previous = this.#mutationIds.get(resourceKey);
    const requestId =
      previous?.fingerprint === fingerprint
        ? previous.requestId
        : this.context.requestId(prefix);
    const requestIdentity = { fingerprint, requestId };
    const pendingIdentity = {};
    this.#mutationIds.set(resourceKey, requestIdentity);
    this.#pendingMutations.set(resourceKey, pendingIdentity);
    this.context.store.setState((state) => ({
      integration: {
        ...state.integration,
        mutations: {
          ...state.integration.mutations,
          [resourceKey]: { status: "pending" },
        },
      },
    }));
    try {
      const resource = await operation(requestId);
      if (this.#mutationIds.get(resourceKey) === requestIdentity) {
        this.#mutationIds.delete(resourceKey);
      }
      if (this.#isCurrentEpoch(epoch)) {
        commit(resource);
        this.#clearFailure(`mutation:${resourceKey}`);
        this.context.store.setState((state) => ({
          integration: {
            ...state.integration,
            mutations: omitKey(state.integration.mutations, resourceKey),
          },
        }));
      }
      return resource;
    } catch (error) {
      if (this.#isCurrentEpoch(epoch)) {
        const failure = toCommandFailure(error, {
          code: "integration_request_failed",
          message: "Integration information could not be updated.",
          action: "Refresh Integrations and retry.",
        });
        this.context.store.setState((state) => ({
          integration: {
            ...state.integration,
            mutations: {
              ...state.integration.mutations,
              [resourceKey]: { status: "failed", failure },
            },
          },
        }));
      }
      throw error;
    } finally {
      if (this.#pendingMutations.get(resourceKey) === pendingIdentity) {
        this.#pendingMutations.delete(resourceKey);
      }
    }
  }

  async #refreshSkillDefaultsAfterConflict(threadId: string): Promise<void> {
    try {
      await this.#refreshThreadSkillDefaults(threadId);
    } catch (error) {
      recordFailure("integrations.skill-defaults.refresh-conflict", error);
    }
  }

  async #refreshPluginGrantsAfterConflict(threadId: string): Promise<void> {
    try {
      await this.#refreshThreadPluginGrants(threadId);
    } catch (error) {
      recordFailure("integrations.plugin-grants.refresh-conflict", error);
    }
  }

  async #refreshResources(resources: Array<"catalog" | "mcp">): Promise<void> {
    const before = this.context.store.getState();
    if (
      before.account.access !== "active" ||
      before.serviceInstanceId === null
    ) {
      this.invalidateEpoch();
      this.context.store.setState(invalidatedIntegrationState());
      return;
    }
    const token = {};
    const epoch = this.#captureReadEpoch(before);
    const refreshes = resources.map((resource) => ({
      failureScope: `refresh:${resource}`,
      operation:
        resource === "catalog"
          ? () => this.#refreshCatalog()
          : () => this.#refreshMcp(),
    }));
    for (const { failureScope } of refreshes) {
      this.#refreshFailureOwners.set(failureScope, token);
    }
    this.#pendingRefreshes.add(token);
    this.#updateSlice({ refreshing: true });
    try {
      await this.#settleOwnedRefreshes(refreshes, token, epoch);
    } finally {
      for (const { failureScope } of refreshes) {
        if (this.#refreshFailureOwners.get(failureScope) === token) {
          this.#refreshFailureOwners.delete(failureScope);
        }
      }
      if (
        this.#pendingRefreshes.delete(token) &&
        this.#pendingRefreshes.size === 0 &&
        this.#isCurrentEpoch(epoch)
      ) {
        this.#updateSlice({ refreshing: false });
      }
    }
  }

  async #refreshCatalog(): Promise<void> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      return;
    const token = this.beginCatalogRead();
    const epoch = this.#captureReadEpoch(before);
    let integrationCatalog: IntegrationCatalogResource;
    try {
      integrationCatalog = await this.context.client.readIntegrationCatalog();
    } catch (error) {
      if (!this.#isCurrentEpoch(epoch) || !this.#catalogReadIsCurrent(token)) {
        throw new StaleIntegrationReadError(error);
      }
      throw error;
    }
    if (!this.#isCurrentEpoch(epoch) || !this.acceptCatalogRead(token)) return;
    this.#updateSlice({ catalog: integrationCatalog });
  }

  async #refreshMcp(): Promise<void> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      return;
    const token = this.beginMcpRead();
    const epoch = this.#captureReadEpoch(before);
    let integrationMcp: IntegrationMcpResource;
    try {
      integrationMcp = await this.context.client.readIntegrationMcp();
    } catch (error) {
      if (!this.#isCurrentEpoch(epoch) || !this.#mcpReadIsCurrent(token)) {
        throw new StaleIntegrationReadError(error);
      }
      throw error;
    }
    if (!this.#isCurrentEpoch(epoch) || !this.acceptMcpRead(token)) return;
    this.#updateSlice({ mcp: integrationMcp });
  }

  async #refreshThreadResources(
    threadId: string,
    resources: Array<"skills" | "plugins">,
  ): Promise<void> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      return;
    const token = {};
    const epoch = this.#captureReadEpoch(before);
    const refreshes = resources.map((resource) => ({
      failureScope: `thread-refresh:${threadId}:${resource}`,
      operation:
        resource === "skills"
          ? () => this.#refreshThreadSkillDefaults(threadId)
          : () => this.#refreshThreadPluginGrants(threadId),
    }));
    for (const { failureScope } of refreshes) {
      this.#refreshFailureOwners.set(failureScope, token);
    }
    const pending =
      this.#pendingThreadRefreshes.get(threadId) ?? new Set<object>();
    pending.add(token);
    this.#pendingThreadRefreshes.set(threadId, pending);
    this.context.store.setState((state) => ({
      integration: {
        ...state.integration,
        threadRefreshing: {
          ...state.integration.threadRefreshing,
          [threadId]: true,
        },
      },
    }));
    try {
      await this.#settleOwnedRefreshes(refreshes, token, epoch);
    } finally {
      for (const { failureScope } of refreshes) {
        if (this.#refreshFailureOwners.get(failureScope) === token) {
          this.#refreshFailureOwners.delete(failureScope);
        }
      }
      const current = this.#pendingThreadRefreshes.get(threadId);
      if (current?.delete(token) && current.size === 0) {
        this.#pendingThreadRefreshes.delete(threadId);
        if (this.#isCurrentEpoch(epoch)) {
          this.context.store.setState((state) => ({
            integration: {
              ...state.integration,
              threadRefreshing: omitKey(
                state.integration.threadRefreshing,
                threadId,
              ),
            },
          }));
        }
      }
    }
  }

  async #settleOwnedRefreshes(
    refreshes: Array<{ failureScope: string; operation: () => Promise<void> }>,
    owner: object,
    epoch: IntegrationEpoch,
  ): Promise<void> {
    const results = await Promise.allSettled(
      refreshes.map(({ failureScope, operation }) =>
        this.#ownedRefresh(failureScope, owner, epoch, operation),
      ),
    );
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected) throw rejected.reason;
  }

  async #ownedRefresh(
    failureScope: string,
    owner: object,
    epoch: IntegrationEpoch,
    operation: () => Promise<void>,
  ): Promise<void> {
    try {
      await operation();
      if (
        this.#isCurrentEpoch(epoch) &&
        this.#refreshFailureOwners.get(failureScope) === owner
      )
        this.#clearFailure(failureScope);
    } catch (error) {
      if (
        !(error instanceof StaleIntegrationReadError) &&
        this.#isCurrentEpoch(epoch) &&
        this.#refreshFailureOwners.get(failureScope) === owner
      ) {
        this.#publishFailure(failureScope, error);
      }
      throw error instanceof StaleIntegrationReadError ? error.cause : error;
    }
  }

  async #refreshThreadSkillDefaults(threadId: string): Promise<void> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      return;
    const token = this.beginThreadSkillRead(threadId);
    const epoch = this.#captureReadEpoch(before);
    let resource: ThreadSkillDefaultsResource;
    try {
      resource = await this.context.client.readThreadSkillDefaults(threadId);
    } catch (error) {
      if (
        !this.#isCurrentEpoch(epoch) ||
        !this.#threadSkillReadIsCurrent(threadId, token)
      )
        throw new StaleIntegrationReadError(error);
      throw error;
    }
    if (
      !this.#isCurrentEpoch(epoch) ||
      !this.acceptThreadSkillRead(threadId, token)
    )
      return;
    this.context.store.setState((state) => ({
      integration: {
        ...state.integration,
        threadSkillDefaults: {
          ...state.integration.threadSkillDefaults,
          [threadId]: resource,
        },
      },
    }));
  }

  async #refreshThreadPluginGrants(threadId: string): Promise<void> {
    const before = this.context.store.getState();
    if (before.account.access !== "active" || before.serviceInstanceId === null)
      return;
    const token = this.beginThreadPluginRead(threadId);
    const epoch = this.#captureReadEpoch(before);
    let resource: ThreadPluginGrantsResource;
    try {
      resource = await this.context.client.readThreadPluginGrants(threadId);
    } catch (error) {
      if (
        !this.#isCurrentEpoch(epoch) ||
        !this.#threadPluginReadIsCurrent(threadId, token)
      )
        throw new StaleIntegrationReadError(error);
      throw error;
    }
    if (
      !this.#isCurrentEpoch(epoch) ||
      !this.acceptThreadPluginRead(threadId, token)
    )
      return;
    this.context.store.setState((state) => ({
      integration: {
        ...state.integration,
        threadPluginGrants: {
          ...state.integration.threadPluginGrants,
          [threadId]: resource,
        },
      },
    }));
  }

  #advanceThreadSkillAuthority(threadId: string): void {
    this.#threadSkillAuthorityVersions.set(
      threadId,
      (this.#threadSkillAuthorityVersions.get(threadId) ?? 0) + 1,
    );
  }

  #advanceThreadPluginAuthority(threadId: string): void {
    this.#threadPluginAuthorityVersions.set(
      threadId,
      (this.#threadPluginAuthorityVersions.get(threadId) ?? 0) + 1,
    );
  }

  #captureReadEpoch(
    state: Pick<WorkbenchState, "serviceInstanceId" | "account">,
  ): IntegrationEpoch {
    return {
      authority: this.#readAuthorityEpoch,
      key: integrationEpoch(state),
      kind: "read",
    };
  }

  #captureMutationEpoch(
    state: Pick<WorkbenchState, "serviceInstanceId" | "account">,
  ): IntegrationEpoch {
    return {
      authority: this.#mutationAuthorityEpoch,
      key: integrationEpoch(state),
      kind: "mutation",
    };
  }

  #isCurrentEpoch(epoch: IntegrationEpoch): boolean {
    const state = this.context.store.getState();
    const authority =
      epoch.kind === "read"
        ? this.#readAuthorityEpoch
        : this.#mutationAuthorityEpoch;
    return (
      authority === epoch.authority &&
      state.account.access === "active" &&
      integrationEpoch(state) === epoch.key
    );
  }

  #catalogReadIsCurrent(token: IntegrationAuthorityReadToken): boolean {
    return (
      token.generation === this.#catalogRefreshGeneration &&
      token.authorityVersion === this.#catalogAuthorityVersion
    );
  }

  #mcpReadIsCurrent(token: IntegrationAuthorityReadToken): boolean {
    return (
      token.generation === this.#mcpRefreshGeneration &&
      token.authorityVersion === this.#mcpAuthorityVersion
    );
  }

  #threadSkillReadIsCurrent(
    threadId: string,
    token: IntegrationAuthorityReadToken,
  ): boolean {
    return (
      token.generation === this.#threadSkillRefreshGenerations.get(threadId) &&
      token.authorityVersion ===
        (this.#threadSkillAuthorityVersions.get(threadId) ?? 0)
    );
  }

  #threadPluginReadIsCurrent(
    threadId: string,
    token: IntegrationAuthorityReadToken,
  ): boolean {
    return (
      token.generation === this.#threadPluginRefreshGenerations.get(threadId) &&
      token.authorityVersion ===
        (this.#threadPluginAuthorityVersions.get(threadId) ?? 0)
    );
  }

  #publishFailure(scope: string, error: unknown): AppFailure {
    const failure = toCommandFailure(error, {
      code: "integration_request_failed",
      message: "Integration information could not be updated.",
      action: "Refresh Integrations and retry.",
    });
    this.#publishedFailures.set(scope, failure);
    this.#updateSlice({ failure });
    return failure;
  }

  #clearFailure(scope: string): void {
    const published = this.#publishedFailures.get(scope);
    if (
      published &&
      this.context.store.getState().integration.failure === published
    ) {
      this.#updateSlice({ failure: null });
    }
    this.#publishedFailures.delete(scope);
  }

  #scheduleRefresh(payload: unknown): void {
    const operation = integrationUpdateTarget(payload);
    const refresh =
      operation.kind === "thread"
        ? this.#refreshThreadResources(operation.threadId, [operation.resource])
        : this.#refreshResources(operation.resources);
    void refresh.catch(recordFailureHandler("integrations.refresh"));
  }
}

class StaleIntegrationReadError extends Error {
  constructor(readonly cause: unknown) {
    super("Stale Integration read rejected.");
  }
}

interface IntegrationEpoch {
  authority: object;
  key: string;
  kind: "read" | "mutation";
}

function integrationEpoch(
  state: Pick<WorkbenchState, "serviceInstanceId" | "account">,
): string {
  return `${state.serviceInstanceId ?? ""}\0${accountIdentity(state.account)}`;
}

function accountIdentity(account: WorkbenchState["account"]): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function integrationStateUnavailable(): LocalApiError {
  return new LocalApiError(409, {
    code: "integration_state_unavailable",
    message: "Authoritative integration state is unavailable.",
    action: "Refresh integrations and retry.",
  });
}

function integrationMutationInProgress(): LocalApiError {
  return new LocalApiError(409, {
    code: "integration_mutation_in_progress",
    message: "An integration change is already in progress.",
    action: "Wait for the current change to finish, then retry.",
  });
}

function isIntegrationRevisionStale(error: unknown): error is LocalApiError {
  return (
    error instanceof LocalApiError &&
    error.code === "integration_revision_stale"
  );
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
