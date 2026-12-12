import type {
  AccountSnapshot,
  CredentialDeleteResource,
  CredentialMutationResource,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { WorkbenchState } from "../workbench-store";
import type { CommandContext } from "./command-context";
import { opaqueMutationIntent } from "./mutation-intent";

export class CredentialMutationCoordinator {
  readonly #mutationOwners = new Map<string, object>();
  readonly #providerGenerations = new Map<string, number>();
  readonly #mutationScopes = new Set<string>();
  #authorityEpoch = 0;
  #authorityKey: string;

  constructor(
    private readonly context: CommandContext,
    private readonly refreshCatalog: () => Promise<void>,
  ) {
    this.#authorityKey = this.#currentAuthorityKey();
  }

  store(
    providerId: string,
    value: string,
    baseUrl?: string | null,
  ): Promise<CredentialMutationResource> {
    const normalizedBaseUrl = baseUrl?.trim() || undefined;
    return this.#mutate(
      providerId,
      "store",
      opaqueMutationIntent([providerId, value, normalizedBaseUrl ?? ""]),
      (requestId) =>
        normalizedBaseUrl !== undefined
          ? this.context.client.storeCredential(
              providerId,
              value,
              requestId,
              normalizedBaseUrl,
            )
          : this.context.client.storeCredential(providerId, value, requestId),
    );
  }

  revalidate(providerId: string): Promise<CredentialMutationResource> {
    return this.#mutate(
      providerId,
      "revalidate",
      "revalidate",
      (requestId) => this.context.client.revalidateCredential(providerId, requestId),
    );
  }

  delete(providerId: string): Promise<CredentialDeleteResource> {
    return this.#mutate(
      providerId,
      "delete",
      "delete",
      (requestId) => this.context.client.deleteCredential(providerId, requestId),
    );
  }

  invalidateCurrentAuthority(): void {
    this.#invalidateAuthority(this.#currentAuthorityKey());
  }

  invalidateAuthority(
    serviceInstanceId: string | null,
    account: AccountSnapshot,
  ): void {
    this.#invalidateAuthority(credentialAuthorityKey(serviceInstanceId, account));
  }

  invalidateChangedProviders(
    previous: WorkbenchState["credentials"],
    incoming: WorkbenchState["credentials"],
  ): void {
    const previousStatuses = new Map(
      previous.map((entry) => [entry.providerId, entry.status]),
    );
    const incomingStatuses = new Map(
      incoming.map((entry) => [entry.providerId, entry.status]),
    );
    for (
      const providerId of new Set([
        ...previousStatuses.keys(),
        ...incomingStatuses.keys(),
      ])
    ) {
      if (previousStatuses.get(providerId) !== incomingStatuses.get(providerId)) {
        this.#invalidateProvider(providerId);
      }
    }
  }

  async #mutate<T>(
    providerId: string,
    operation: "store" | "revalidate" | "delete",
    intent: string,
    execute: (requestId: string) => Promise<T>,
  ): Promise<T> {
    this.#syncAuthority();
    if (this.context.store.getState().credentialMutationByProvider[providerId]) {
      throw new LocalApiError(409, {
        code: "request_in_flight",
        message: "A Credential mutation is already in flight.",
        action: "Wait for the current Credential operation to finish.",
      });
    }
    const authorityEpoch = this.#authorityEpoch;
    const providerGeneration = this.#providerGeneration(providerId);
    const scope = [
      "credential",
      providerId,
      authorityEpoch,
      providerGeneration,
      operation,
    ].join(":");
    this.#mutationScopes.add(scope);
    const owner = {};
    this.#mutationOwners.set(providerId, owner);
    this.context.store.setState((state) => ({
      credentialMutationByProvider: {
        ...state.credentialMutationByProvider,
        [providerId]: operation,
      },
    }));
    try {
      const result = await this.context.mutations.intentMutation({
        family: scope,
        intent,
        prefix: `credential-${operation}`,
        operation: execute,
        canCommit: () =>
          this.#mutationOwners.get(providerId) === owner
          && authorityEpoch === this.#authorityEpoch
          && providerGeneration === this.#providerGeneration(providerId),
      });
      if (
        authorityEpoch === this.#authorityEpoch
        && providerGeneration === this.#providerGeneration(providerId)
      ) {
        this.#invalidateProvider(providerId);
      }
      this.#mutationScopes.delete(scope);
      return result;
    } finally {
      if (
        this.#mutationOwners.get(providerId) === owner
        && authorityEpoch === this.#authorityEpoch
      ) {
        await this.refreshCatalog();
        if (this.#mutationOwners.get(providerId) === owner) {
          this.#mutationOwners.delete(providerId);
          this.context.store.setState((state) => {
            const credentialMutationByProvider = {
              ...state.credentialMutationByProvider,
            };
            delete credentialMutationByProvider[providerId];
            return { credentialMutationByProvider };
          });
        }
      }
    }
  }

  #currentAuthorityKey(): string {
    const state = this.context.store.getState();
    return credentialAuthorityKey(state.serviceInstanceId, state.account);
  }

  #syncAuthority(): void {
    const authorityKey = this.#currentAuthorityKey();
    if (authorityKey !== this.#authorityKey) this.#invalidateAuthority(authorityKey);
  }

  #invalidateAuthority(authorityKey: string): void {
    this.#authorityEpoch += 1;
    this.#authorityKey = authorityKey;
    this.#providerGenerations.clear();
    this.#mutationOwners.clear();
    this.context.store.setState({ credentialMutationByProvider: {} });
    for (const scope of this.#mutationScopes) {
      this.context.mutations.reconcileIntentFamily(scope);
    }
    this.#mutationScopes.clear();
  }

  #providerGeneration(providerId: string): number {
    return this.#providerGenerations.get(providerId) ?? 0;
  }

  #invalidateProvider(providerId: string): void {
    this.#providerGenerations.set(
      providerId,
      this.#providerGeneration(providerId) + 1,
    );
    const prefix = `credential:${providerId}:`;
    for (const scope of this.#mutationScopes) {
      if (!scope.startsWith(prefix)) continue;
      this.context.mutations.reconcileIntentFamily(scope);
      this.#mutationScopes.delete(scope);
    }
  }
}

function credentialAuthorityKey(
  serviceInstanceId: string | null,
  account: AccountSnapshot,
): string {
  return JSON.stringify([
    serviceInstanceId,
    account.accountEpoch ?? 0,
    account.authoritySource ?? "fixture",
    account.authenticated,
    account.access,
    account.accountId ?? account.user?.id ?? null,
  ]);
}
