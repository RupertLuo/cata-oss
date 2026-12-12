import type { AppFailure } from "../../local-backend/app-failure";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { WorkbenchStore } from "../workbench-store";
import { toCommandFailure } from "./command-failure";
import type { RequestIdFactory } from "./command-context";

interface MutationOptions<T> {
  canCommit?: () => boolean;
  operation(requestId: string): Promise<T>;
  initialRequestId?: string;
  prefix: string;
  publishError?: boolean | ((error: unknown) => boolean);
  reconciliationFamily?: string;
  scope: string;
}

interface IntentMutationOptions<T> {
  canCommit?: () => boolean;
  family: string;
  intent: string;
  initialRequestId?: string;
  operation(requestId: string): Promise<T>;
  prefix: string;
  publishError?: boolean | ((error: unknown) => boolean);
}

export class MutationAuthorityChangedError extends Error {
  override readonly name = "MutationAuthorityChangedError";

  constructor(readonly cause?: unknown) {
    super("Mutation authority changed before the operation settled.");
  }
}

export class MutationCoordinator {
  #authorityEpoch: object = {};
  readonly #invocationOwners = new Map<string, object>();
  readonly #inFlightMutations = new Map<string, Promise<unknown>>();
  readonly #pendingIds = new Map<string, string>();
  readonly #publishedFailures = new Map<string, AppFailure>();
  readonly #reconciliationFailures = new Map<string, unknown>();
  readonly #retainedIntentScopes = new Map<string, string>();

  constructor(
    private readonly store: WorkbenchStore,
    private readonly requestId: RequestIdFactory,
  ) {}

  mutation<T>(options: MutationOptions<T>): Promise<T> {
    const family = options.reconciliationFamily ?? options.scope;
    if (this.#reconciliationFailures.has(family)) {
      return Promise.reject(this.#reconciliationFailures.get(family));
    }
    const existing = this.#inFlightMutations.get(options.scope);
    if (existing) return existing as Promise<T>;
    let execution!: Promise<T>;
    execution = this.#executeMutation(options, family).finally(() => {
      if (this.#inFlightMutations.get(options.scope) === execution) {
        this.#inFlightMutations.delete(options.scope);
      }
    });
    this.#inFlightMutations.set(options.scope, execution);
    return execution;
  }

  async #executeMutation<T>({
    canCommit = () => true,
    initialRequestId,
    operation,
    prefix,
    publishError = true,
    scope,
  }: MutationOptions<T>, reconciliationFamily: string): Promise<T> {
    const requestId = this.#pendingIds.get(scope) ?? initialRequestId ?? this.requestId(prefix);
    const authorityEpoch = this.#authorityEpoch;
    const owner = {};
    this.#pendingIds.set(scope, requestId);
    this.#invocationOwners.set(scope, owner);
    const canPublish = () =>
      this.#authorityEpoch === authorityEpoch &&
      this.#invocationOwners.get(scope) === owner &&
      canCommit();
    let result: T;
    try {
      result = await operation(requestId);
    } catch (error) {
      const current = canPublish();
      if (!current) throw new MutationAuthorityChangedError(error);
      if (current) {
        this.#invocationOwners.delete(scope);
        const disposition = retryDisposition(error);
        if (disposition === "release") this.#pendingIds.delete(scope);
        if (disposition === "reconcile") {
          this.#reconciliationFailures.set(reconciliationFamily, error);
        }
      }
      const shouldPublishError = typeof publishError === "function"
        ? publishError(error)
        : publishError;
      if (current && shouldPublishError) {
        const failure = toCommandFailure(error, {
          code: "request_failed",
          message: "The command could not be completed.",
          action: "Retry the operation.",
        });
        this.#publishedFailures.set(scope, failure);
        this.store.setState({ failure });
      }
      throw error;
    }
    if (!canPublish()) throw new MutationAuthorityChangedError();
    this.#pendingIds.delete(scope);
    this.#invocationOwners.delete(scope);
    this.#reconciliationFailures.delete(reconciliationFamily);
    const published = this.#publishedFailures.get(scope);
    if (published && this.store.getState().failure === published) {
      this.store.setState({ failure: null });
    }
    this.#publishedFailures.delete(scope);
    return result;
  }

  intentMutation<T>({
    canCommit = () => true,
    family,
    initialRequestId,
    intent,
    operation,
    prefix,
    publishError = true,
  }: IntentMutationOptions<T>): Promise<T> {
    const scope = `${family}:${intent}`;
    const priorScope = this.#retainedIntentScopes.get(family);
    if (priorScope !== scope) {
      if (priorScope) this.#pendingIds.delete(priorScope);
      if (priorScope) this.#forgetPublishedFailure(priorScope);
      if (priorScope) this.#invocationOwners.delete(priorScope);
      this.#retainedIntentScopes.set(family, scope);
    }
    const execution = this.mutation({
      scope,
      reconciliationFamily: family,
      initialRequestId,
      prefix,
      operation,
      publishError,
      canCommit: () => this.#retainedIntentScopes.get(family) === scope && canCommit(),
    });
    return execution.then((value) => {
      if (
        this.#retainedIntentScopes.get(family) === scope
        && !this.#pendingIds.has(scope)
        && !this.#reconciliationFailures.has(family)
      ) this.#retainedIntentScopes.delete(family);
      return value;
    });
  }

  forgetScope(scope: string): void {
    this.#invocationOwners.delete(scope);
    this.#pendingIds.delete(scope);
    this.#forgetPublishedFailure(scope);
  }

  forgetIntentFamily(family: string): void {
    const scope = this.#retainedIntentScopes.get(family);
    if (scope) this.forgetScope(scope);
    this.#retainedIntentScopes.delete(family);
  }

  reconcileIntentFamily(family: string): void {
    this.#reconciliationFailures.delete(family);
    this.forgetIntentFamily(family);
  }

  captureAuthority(): object {
    return this.#authorityEpoch;
  }

  authorityIsCurrent(token: object): boolean {
    return token === this.#authorityEpoch;
  }

  clearVisiblePublishedFailure(): void {
    const failure = this.store.getState().failure;
    if (
      failure
      && [...this.#publishedFailures.values()].includes(failure)
    ) this.store.setState({ failure: null });
  }

  reset(): void {
    this.invalidateAuthority();
  }

  invalidateAuthority(): void {
    this.invalidatePublicationAuthority();
    this.#inFlightMutations.clear();
    this.#pendingIds.clear();
    this.#reconciliationFailures.clear();
    this.#retainedIntentScopes.clear();
  }

  invalidatePublicationAuthority(): void {
    this.#authorityEpoch = {};
    const failure = this.store.getState().failure;
    if (
      failure
      && [...this.#publishedFailures.values()].includes(failure)
    ) this.store.setState({ failure: null });
    this.#invocationOwners.clear();
    this.#publishedFailures.clear();
  }

  #forgetPublishedFailure(scope: string): void {
    const published = this.#publishedFailures.get(scope);
    if (published && this.store.getState().failure === published) {
      this.store.setState({ failure: null });
    }
    this.#publishedFailures.delete(scope);
  }
}

function retryDisposition(error: unknown): "retain" | "release" | "reconcile" {
  if (!(error instanceof LocalApiError)) return "retain";
  if ([
    "idempotency_fingerprint_mismatch",
    "request_id_payload_mismatch",
  ].includes(error.code)) return "release";
  if ([
    "idempotency_state_lost",
    "integration_refresh_required",
    "integration_state_conflict",
  ].includes(error.code)) return "reconcile";
  return "retain";
}
