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
  CredentialDeleteResource,
  CredentialMutationResource,
  EventEnvelope,
  LocalProfilesSnapshot,
  RuntimeDiagnosticResource,
  SettingsResource,
  SettingsUpdateRequest,
} from "../../local-backend/contracts";
import { accountAuthorityIdentity } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  recordFailure,
  recordFailureHandler,
} from "../../platform/error-diagnostics";
import {
  reconcileSelectedModel,
  selectReadyModel,
} from "../workbench-store";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { CredentialMutationCoordinator } from "./CredentialMutationCoordinator";
import { opaqueMutationIntent } from "./mutation-intent";
import { SettingsPersistenceCoordinator } from "./SettingsPersistenceCoordinator";

export class SettingsCommands {
  #catalogGeneration = 0;
  #runtimeDiagnosticsGeneration = 0;
  #publishedCatalogFailure: AppFailure | null = null;
  #publishedRuntimeDiagnosticsFailure: AppFailure | null = null;
  readonly #credentials: CredentialMutationCoordinator;
  readonly #settings: SettingsPersistenceCoordinator;

  constructor(
    private readonly context: CommandContext,
  ) {
    this.#credentials = new CredentialMutationCoordinator(
      context,
      () => this.refreshCatalog(),
    );
    this.#settings = new SettingsPersistenceCoordinator(context);
  }

  beginAppearanceAuthority(): object {
    return this.#settings.beginAppearanceAuthority();
  }

  applyAppearanceForAuthority(
    owner: object,
    appearance: SettingsResource["appearance"],
    canApply: () => boolean,
  ): Promise<boolean> {
    return this.#settings.applyAppearanceForAuthority(
      owner,
      appearance,
      canApply,
    );
  }

  selectModel(modelId: string): void {
    const state = this.context.store.getState();
    if (!selectReadyModel(state, modelId)) throw modelUnavailable();
    this.context.store.setState({ selectedModelId: modelId });
  }

  selectDefaultModel(): void {
    const state = this.context.store.getState();
    if (state.catalogStatus !== "ready" || !state.providerCatalog) return;
    const modelId = reconcileSelectedModel(state.providerCatalog, null);
    if (modelId) this.context.store.setState({ selectedModelId: modelId });
  }

  async storeCredential(
    providerId: string,
    value: string,
    baseUrl?: string | null,
  ): Promise<CredentialMutationResource> {
    return this.#credentials.store(providerId, value, baseUrl);
  }

  revalidateCredential(providerId: string): Promise<CredentialMutationResource> {
    return this.#credentials.revalidate(providerId);
  }

  deleteCredential(providerId: string): Promise<CredentialDeleteResource> {
    return this.#credentials.delete(providerId);
  }

  async refreshCatalog(): Promise<void> {
    const generation = ++this.#catalogGeneration;
    const epoch = this.context.store.getState();
    if (epoch.account.access !== "active") {
      this.context.store.setState(clearCatalogState());
      return;
    }
    const identity = accountIdentity(epoch.account);
    const serviceInstanceId = epoch.serviceInstanceId;
    this.#clearCatalogFailure();
    this.context.store.setState({
      catalogStatus: "loading",
    });
    try {
      const [catalog, credentials] = await Promise.all([
        this.context.client.listProviders(),
        this.context.client.listCredentials(),
      ]);
      if (!this.#isCurrentCatalogEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) return;
      this.#credentials.invalidateChangedProviders(
        this.context.store.getState().credentials,
        credentials.data,
      );
      this.context.store.setState((state) => ({
        providerCatalog: catalog,
        credentials: credentials.data,
        catalogStatus: "ready",
        selectedModelId: reconcileSelectedModel(catalog, state.selectedModelId),
      }));
      this.#clearCatalogFailure();
    } catch (error) {
      recordFailure("settings.catalog.refresh", error);
      if (!this.#isCurrentCatalogEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) return;
      const failure = catalogFailure(error);
      this.#publishedCatalogFailure = failure;
      this.context.store.setState({
        providerCatalog: null,
        credentials: [],
        catalogStatus: "error",
        catalogFailure: failure,
        selectedModelId: null,
      });
    }
  }

  async updateSettings(
    request: SettingsUpdateRequest,
  ): Promise<SettingsResource> {
    return this.#settings.update(request);
  }

  async refreshSettings(): Promise<SettingsResource> {
    return this.#settings.refresh();
  }

  async refreshDataHealth(): Promise<void> {
    this.context.store.setState({ refreshingDataHealth: true });
    try {
      const dataHealth = await this.context.client.readDataHealth();
      this.context.store.setState({ dataHealth, refreshingDataHealth: false });
    } catch (error) {
      recordFailure("settings.data-health.refresh", error);
      this.context.store.setState({ refreshingDataHealth: false });
    }
  }

  async readLocalProfiles(): Promise<LocalProfilesSnapshot> {
    return this.context.client.readLocalProfiles();
  }

  async selectLocalProfile(
    accountId: string | null,
  ): Promise<LocalProfilesSnapshot> {
    return this.context.client.selectLocalProfile(accountId);
  }

  async refreshRuntimeDiagnostics(): Promise<RuntimeDiagnosticResource> {
    const generation = ++this.#runtimeDiagnosticsGeneration;
    const epoch = this.context.store.getState();
    const identity = accountIdentity(epoch.account);
    const serviceInstanceId = epoch.serviceInstanceId;
    this.#clearRuntimeDiagnosticsFailure();
    this.context.store.setState({
      refreshingRuntimeDiagnostics: true,
    });
    try {
      const diagnostics = await this.context.client.readRuntimeDiagnostics();
      if (!this.#isCurrentRuntimeDiagnosticsEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) return diagnostics;
      this.context.store.setState({
        runtimeDiagnostics: diagnostics,
        refreshingRuntimeDiagnostics: false,
      });
      this.#clearRuntimeDiagnosticsFailure();
      return diagnostics;
    } catch (error) {
      if (this.#isCurrentRuntimeDiagnosticsEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) {
        const failure = runtimeDiagnosticsFailure(error);
        this.#publishedRuntimeDiagnosticsFailure = failure;
        this.context.store.setState({
          refreshingRuntimeDiagnostics: false,
          runtimeDiagnosticsFailure: failure,
        });
      }
      throw error;
    }
  }

  async updateAutoCompactSettings(
    request: AutoCompactSettingsRequest,
  ): Promise<AutoCompactSettingsResource> {
    this.context.store.setState({ savingAutoCompactSettings: true });
    try {
      const settings = await this.context.mutations.intentMutation({
        family: "context-compaction.settings",
        intent: JSON.stringify(request),
        prefix: "auto-compact-settings",
        operation: (requestId) =>
          this.context.client.updateAutoCompactSettings(request, requestId),
      });
      this.context.store.setState({
        autoCompactSettings: settings,
        savingAutoCompactSettings: false,
      });
      return settings;
    } catch (error) {
      this.context.store.setState({ savingAutoCompactSettings: false });
      throw error;
    }
  }

  async login(request: AccountLoginRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(
      "account.login",
      opaqueMutationIntent(request),
      "login",
      (requestId) => this.context.client.login(request, requestId),
    );
  }

  async loginV2(request: AccountLoginV2Request): Promise<AccountSnapshot> {
    return this.#accountMutation(
      "account.login-v2",
      opaqueMutationIntent(request),
      "login-v2",
      (requestId) => this.context.client.loginV2(request, requestId),
    );
  }

  registerStart(request: AccountRegisterStartRequest): Promise<void> {
    return this.#accountRecoveryMutation(
      "account.register-start",
      "register-start",
      request,
      (requestId) => this.context.client.registerStart(request, requestId),
    );
  }

  registerVerify(request: AccountRegisterVerifyRequest): Promise<void> {
    return this.#accountRecoveryMutation(
      "account.register-verify",
      "register-verify",
      request,
      (requestId) => this.context.client.registerVerify(request, requestId),
    );
  }

  passwordResetStart(request: AccountPasswordResetStartRequest): Promise<void> {
    return this.#accountRecoveryMutation(
      "account.password-reset-start",
      "password-reset-start",
      request,
      (requestId) => this.context.client.passwordResetStart(request, requestId),
    );
  }

  passwordResetComplete(request: AccountPasswordResetCompleteRequest): Promise<void> {
    return this.#accountRecoveryMutation(
      "account.password-reset-complete",
      "password-reset-complete",
      request,
      (requestId) => this.context.client.passwordResetComplete(request, requestId),
    );
  }

  async register(request: AccountRegisterRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(
      "account.register",
      opaqueMutationIntent(request),
      "register",
      (requestId) => this.context.client.register(request, requestId),
    );
  }

  async redeem(request: AccountRedeemRequest): Promise<AccountSnapshot> {
    return this.#accountMutation(
      "account.redeem",
      opaqueMutationIntent(request),
      "redeem",
      (requestId) => this.context.client.redeem(request, requestId),
    );
  }

  logout(): Promise<AccountSnapshot> {
    return this.#accountMutation(
      "account.logout",
      "logout",
      "logout",
      (requestId) => this.context.client.logout(requestId),
    );
  }

  invalidate(): void {
    this.#catalogGeneration += 1;
    this.#runtimeDiagnosticsGeneration += 1;
    const settingsFailure = this.#settings.invalidate();
    const state = this.context.store.getState();
    this.context.store.setState({
      catalogFailure: state.catalogFailure === this.#publishedCatalogFailure
        ? null
        : state.catalogFailure,
      runtimeDiagnosticsFailure:
        state.runtimeDiagnosticsFailure
          === this.#publishedRuntimeDiagnosticsFailure
          ? null
          : state.runtimeDiagnosticsFailure,
      settingsFailure,
    });
    this.#publishedCatalogFailure = null;
    this.#publishedRuntimeDiagnosticsFailure = null;
    this.#credentials.invalidateCurrentAuthority();
  }

  acceptAppliedEvents(events: EventEnvelope[]): void {
    const hasAccountUpdate = events.some(
      (event) => event.kind === "account.updated",
    );
    if (
      (hasAccountUpdate
        && this.context.store.getState().account.access === "active")
      || events.some((event) => event.kind === "catalog.updated")
    ) {
      void this.refreshCatalog();
    }
    const hasSettingsUpdate = this.#settings.acceptAppliedEvents(events);
    if (
      !hasSettingsUpdate
      && hasAccountUpdate
      && this.context.store.getState().account.access === "active"
    ) {
      void this.refreshSettings().catch(recordFailureHandler("settings.refresh"));
    }
  }

  async #accountMutation(
    family: string,
    intent: string,
    prefix: string,
    operation: (requestId: string) => Promise<AccountSnapshot>,
  ): Promise<AccountSnapshot> {
    const account = await this.context.mutations.intentMutation({
      family,
      intent,
      prefix,
      operation,
    });
    const previousAccount = this.context.store.getState().account;
    if (isOlderOrConflictingAuthority(previousAccount, account)) {
      throw LocalApiError.contract();
    }
    this.#credentials.invalidateAuthority(
      this.context.store.getState().serviceInstanceId,
      account,
    );
    this.#catalogGeneration += 1;
    this.#runtimeDiagnosticsGeneration += 1;
    this.#settings.acceptAccountCommit();
    this.#publishedCatalogFailure = null;
    this.#publishedRuntimeDiagnosticsFailure = null;
    return account;
  }

  #accountRecoveryMutation(
    family: string,
    prefix: string,
    request: unknown,
    operation: (requestId: string) => Promise<void>,
  ): Promise<void> {
    return this.context.mutations.intentMutation({
      family,
      intent: opaqueMutationIntent(request),
      prefix,
      operation,
    });
  }

  #isCurrentCatalogEpoch(
    generation: number,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    const current = this.context.store.getState();
    return generation === this.#catalogGeneration
      && identity === accountIdentity(current.account)
      && serviceInstanceId === current.serviceInstanceId;
  }

  #isCurrentRuntimeDiagnosticsEpoch(
    generation: number,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    const current = this.context.store.getState();
    return generation === this.#runtimeDiagnosticsGeneration
      && accountIdentity(current.account) === identity
      && current.account.access === "active"
      && current.serviceInstanceId === serviceInstanceId;
  }

  #clearCatalogFailure(): void {
    if (
      this.#publishedCatalogFailure
      && this.context.store.getState().catalogFailure
        === this.#publishedCatalogFailure
    ) this.context.store.setState({ catalogFailure: null });
    this.#publishedCatalogFailure = null;
  }

  #clearRuntimeDiagnosticsFailure(): void {
    if (
      this.#publishedRuntimeDiagnosticsFailure
      && this.context.store.getState().runtimeDiagnosticsFailure
        === this.#publishedRuntimeDiagnosticsFailure
    ) this.context.store.setState({ runtimeDiagnosticsFailure: null });
    this.#publishedRuntimeDiagnosticsFailure = null;
  }
}

function clearCatalogResources() {
  return {
    providerCatalog: null,
    credentials: [],
    catalogStatus: "idle" as const,
    catalogFailure: null,
    selectedModelId: null,
  };
}

function clearCatalogState() {
  return {
    ...clearCatalogResources(),
    credentialMutationByProvider: {},
  };
}

function modelUnavailable(): LocalApiError {
  return new LocalApiError(409, {
    code: "model_unavailable",
    message: "The selected Cata model is unavailable.",
    action: "Choose a verified model in Provider settings and retry.",
  });
}

function accountIdentity(account: AccountSnapshot): string {
  return accountAuthorityIdentity(account);
}

function isOlderOrConflictingAuthority(
  current: AccountSnapshot,
  incoming: AccountSnapshot,
): boolean {
  if (current.accountEpoch === undefined || incoming.accountEpoch === undefined) {
    return false;
  }
  const currentEpoch = current.accountEpoch ?? 0;
  const incomingEpoch = incoming.accountEpoch ?? 0;
  if (incomingEpoch !== currentEpoch) return incomingEpoch < currentEpoch;
  return current.authenticated !== incoming.authenticated
    || current.access !== incoming.access
    || (current.accountId ?? current.user?.id ?? null)
      !== (incoming.accountId ?? incoming.user?.id ?? null)
    || (current.authoritySource ?? "fixture")
      !== (incoming.authoritySource ?? "fixture");
}

function catalogFailure(error: unknown): AppFailure {
  return toCommandFailure(error, {
    code: "catalog_request_failed",
    message: "Provider and Credential information could not be loaded.",
    action: "Refresh Provider settings and retry.",
  });
}

function runtimeDiagnosticsFailure(error: unknown): AppFailure {
  return toCommandFailure(error, {
    code: "runtime_diagnostics_failed",
    message: "Runtime diagnostics could not be loaded.",
    action: "Retry diagnostics after Cata Local Backend reconnects.",
  });
}
