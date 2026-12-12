import type {
  AccountSnapshot,
  EventEnvelope,
  SettingsResource,
  SettingsUpdateRequest,
} from "../../local-backend/contracts";
import { accountAuthorityIdentity } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import { applyAppearance } from "../../platform/apply-appearance";
import {
  recordFailure,
  recordFailureHandler,
} from "../../platform/error-diagnostics";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { MutationAuthorityChangedError } from "./mutation-coordinator";

export class SettingsPersistenceCoordinator {
  #appearanceOwner: object | null = null;
  #appearanceQueue: Promise<void> = Promise.resolve();
  #generation = 0;
  #pendingMutation: { intent: string } | null = null;
  readonly #publishedFailures = new Map<string, AppFailure>();

  constructor(private readonly context: CommandContext) {}

  beginAppearanceAuthority(): object {
    const owner = {};
    this.#appearanceOwner = owner;
    return owner;
  }

  applyAppearanceForAuthority(
    owner: object,
    appearance: SettingsResource["appearance"],
    canApply: () => boolean,
  ): Promise<boolean> {
    return this.#enqueueAppearance(
      appearance,
      () => this.#appearanceOwner === owner && canApply(),
    );
  }

  async update(request: SettingsUpdateRequest): Promise<SettingsResource> {
    const generation = ++this.#generation;
    this.#claimUnownedFailure("mutation");
    this.#clearFailure("mutation");
    this.context.store.setState({ savingSettings: true });
    const intent = settingsMutationIntent(request);
    const owner = { intent };
    this.#pendingMutation = owner;
    const epoch = this.context.store.getState();
    const identity = accountIdentity(epoch.account);
    const serviceInstanceId = epoch.serviceInstanceId;
    let responseRevision: number | null = null;
    let responseSettings: SettingsResource | null = null;
    try {
      const result = await this.context.mutations.intentMutation({
        family: "settings.update",
        intent,
        prefix: "settings",
        operation: async (requestId) => {
          const settings = await this.context.client.updateSettings(
            request,
            requestId,
          );
          responseSettings = settings;
          responseRevision = settings.revision;
          if (!this.#isCurrentMutation(
            owner,
            generation,
            identity,
            serviceInstanceId,
            settings.revision,
          )) return { applied: false, settings };
          const appearanceOwner = this.beginAppearanceAuthority();
          const applied = await this.applyAppearanceForAuthority(
            appearanceOwner,
            settings.appearance,
            () => this.#isCurrentMutation(
              owner,
              generation,
              identity,
              serviceInstanceId,
              settings.revision,
            ),
          );
          return { applied, settings };
        },
        canCommit: () => this.#isCurrentMutation(
          owner,
          generation,
          identity,
          serviceInstanceId,
          responseRevision ?? Number.MAX_SAFE_INTEGER,
        ),
      });
      const { applied, settings } = result;
      if (applied && this.#isCurrentMutation(
        owner,
        generation,
        identity,
        serviceInstanceId,
        settings.revision,
      )) {
        this.#pendingMutation = null;
        this.context.store.setState({ settings, savingSettings: false });
        this.#clearFailure("mutation");
      } else if (this.#pendingMutation === owner) {
        this.#pendingMutation = null;
        this.context.store.setState({ savingSettings: false });
      }
      return settings;
    } catch (error) {
      if (error instanceof MutationAuthorityChangedError && responseSettings) {
        if (this.#pendingMutation === owner) {
          this.#pendingMutation = null;
          this.context.store.setState({ savingSettings: false });
        }
        return responseSettings;
      }
      const failure = settingsFailure(error);
      const current = this.#isCurrentMutation(
        owner,
        generation,
        identity,
        serviceInstanceId,
        responseRevision ?? Number.MAX_SAFE_INTEGER,
      );
      if (current) {
        this.#publishedFailures.set("mutation", failure);
        this.context.store.setState({
          savingSettings: false,
          settingsFailure: failure,
        });
      } else if (this.#pendingMutation === owner) {
        this.#pendingMutation = null;
        this.context.store.setState({ savingSettings: false });
      }
      if (
        error instanceof LocalApiError
        && error.code === "settings_revision_conflict"
      ) {
        await this.refresh().catch(recordFailureHandler("settings.refresh"));
      }
      throw error;
    }
  }

  async refresh(): Promise<SettingsResource> {
    const generation = ++this.#generation;
    const epoch = this.context.store.getState();
    const identity = accountIdentity(epoch.account);
    const serviceInstanceId = epoch.serviceInstanceId;
    this.#clearFailure("read");
    try {
      const settings = await this.context.client.readSettings();
      if (!this.#isCurrentEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) return settings;
      const appearanceOwner = this.beginAppearanceAuthority();
      const applied = await this.applyAppearanceForAuthority(
        appearanceOwner,
        settings.appearance,
        () => this.#isCurrentEpoch(
          generation,
          identity,
          serviceInstanceId,
        ) && (this.context.store.getState().settings?.revision ?? 0)
          <= settings.revision,
      );
      if (
        !applied
        || !this.#isCurrentEpoch(generation, identity, serviceInstanceId)
        || (this.context.store.getState().settings?.revision ?? 0)
          > settings.revision
      ) {
        return settings;
      }
      this.context.store.setState({ settings });
      this.#clearFailure("read");
      return settings;
    } catch (error) {
      if (this.#isCurrentEpoch(
        generation,
        identity,
        serviceInstanceId,
      )) this.#publishFailure("read", error);
      throw error;
    }
  }

  invalidate(): AppFailure | null {
    this.#appearanceOwner = null;
    this.#generation += 1;
    this.#pendingMutation = null;
    this.context.store.setState({ savingSettings: false });
    const state = this.context.store.getState();
    const settingsFailure = state.settingsFailure
      && [...this.#publishedFailures.values()].includes(state.settingsFailure)
      ? null
      : state.settingsFailure;
    this.#publishedFailures.clear();
    return settingsFailure;
  }

  acceptAccountCommit(): void {
    this.#generation += 1;
    this.#pendingMutation = null;
    this.#publishedFailures.clear();
  }

  acceptAppliedEvents(events: readonly EventEnvelope[]): boolean {
    const hasSettingsUpdate = events.some(
      (event) => event.kind === "settings.updated",
    );
    if (!hasSettingsUpdate) return false;

    if (!this.#pendingMutation) this.#generation += 1;
    const appearanceOwner = this.beginAppearanceAuthority();
    const epoch = this.context.store.getState();
    const identity = accountIdentity(epoch.account);
    const serviceInstanceId = epoch.serviceInstanceId;
    const settings = epoch.settings;
    if (settings) {
      const revision = settings.revision;
      void this.applyAppearanceForAuthority(
        appearanceOwner,
        settings.appearance,
        () => this.#isCurrentAppearanceEvent(
          appearanceOwner,
          identity,
          serviceInstanceId,
          revision,
        ),
      ).then(
        (applied) => {
          if (applied && this.#isCurrentAppearanceEvent(
            appearanceOwner,
            identity,
            serviceInstanceId,
            revision,
          )) this.#clearFailure("appearance");
        },
        (error: unknown) => {
          recordFailure("settings.appearance.event", error);
          if (this.#isCurrentAppearanceEvent(
            appearanceOwner,
            identity,
            serviceInstanceId,
            revision,
          )) {
            this.#publishFailure(
              "appearance",
              error,
              {
                code: "settings_appearance_host_failed",
                message: "The desktop host could not apply the saved appearance.",
                action: "Restart Cata and retry.",
              },
            );
          }
        },
      );
    }
    return true;
  }

  #isCurrentEpoch(
    generation: number,
    identity: string,
    serviceInstanceId: string | null,
  ): boolean {
    const current = this.context.store.getState();
    return generation === this.#generation
      && accountIdentity(current.account) === identity
      && current.account.access === "active"
      && current.serviceInstanceId === serviceInstanceId;
  }

  #isCurrentMutation(
    owner: { intent: string },
    generation: number,
    identity: string,
    serviceInstanceId: string | null,
    revision: number,
  ): boolean {
    const current = this.context.store.getState();
    return this.#pendingMutation === owner
      && generation === this.#generation
      && accountIdentity(current.account) === identity
      && current.account.access === "active"
      && current.serviceInstanceId === serviceInstanceId
      && (current.settings?.revision ?? 0) <= revision;
  }

  #enqueueAppearance(
    appearance: SettingsResource["appearance"],
    canApply: () => boolean,
  ): Promise<boolean> {
    const operation = this.#appearanceQueue
      .catch(recordFailureHandler("settings.appearance.queue"))
      .then(async () => {
        if (!canApply()) return false;
        try {
          await applyAppearance(appearance);
        } catch (error) {
          if (!canApply()) return false;
          throw error;
        }
        return canApply();
      });
    // The caller retains the rejection. allSettled only reopens the queue.
    this.#appearanceQueue = Promise.allSettled([operation]).then(() => undefined);
    return operation;
  }

  #isCurrentAppearanceEvent(
    owner: object,
    identity: string,
    serviceInstanceId: string | null,
    revision: number,
  ): boolean {
    const current = this.context.store.getState();
    return this.#appearanceOwner === owner
      && accountIdentity(current.account) === identity
      && current.account.access === "active"
      && current.serviceInstanceId === serviceInstanceId
      && current.settings?.revision === revision;
  }

  #publishFailure(
    scope: string,
    error: unknown,
    fallback: Parameters<typeof toCommandFailure>[1] = {
      code: "settings_request_failed",
      message: "Settings could not be loaded.",
      action: "Refresh Settings and retry.",
    },
  ): void {
    const failure = toCommandFailure(error, fallback);
    this.#publishedFailures.set(scope, failure);
    this.context.store.setState({ settingsFailure: failure });
  }

  #clearFailure(scope: string): void {
    const failure = this.#publishedFailures.get(scope);
    if (failure && this.context.store.getState().settingsFailure === failure) {
      this.context.store.setState({ settingsFailure: null });
    }
    this.#publishedFailures.delete(scope);
  }

  #claimUnownedFailure(scope: string): void {
    const current = this.context.store.getState().settingsFailure;
    if (
      current
      && ![...this.#publishedFailures.values()].includes(current)
    ) this.#publishedFailures.set(scope, current);
  }
}

function accountIdentity(account: AccountSnapshot): string {
  return accountAuthorityIdentity(account);
}

function settingsMutationIntent(request: SettingsUpdateRequest): string {
  return JSON.stringify({
    expectedRevision: request.expectedRevision,
    appearance: {
      theme: request.appearance.theme,
      language: request.appearance.language,
    },
    privacy: { showReasoning: request.privacy.showReasoning },
    permissions: {
      approvalPolicy: request.permissions.approvalPolicy,
      sandbox: request.permissions.sandbox,
    },
    confirmDangerousAccess: request.confirmDangerousAccess,
  });
}

function settingsFailure(error: unknown): AppFailure {
  return toCommandFailure(error, {
    code: "settings_request_failed",
    message: "Settings could not be updated.",
    action: "Refresh Settings and retry.",
  });
}
