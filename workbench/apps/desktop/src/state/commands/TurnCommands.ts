import type {
  InteractionResponse,
  PendingInteraction,
  SkillReference,
  ThreadResource,
  TurnResource,
  TurnStartRequest,
  TurnStartResource,
  TurnSteerRequest,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { CommandContext } from "./command-context";

// Bounded: the list only has to outlive the customer noticing it.
const DISCARDED_GUIDANCE_MEMORY = 20;
import { MutationAuthorityChangedError } from "./mutation-coordinator";
import { opaqueMutationIntent } from "./mutation-intent";
import { recordFailureHandler } from "../../platform/error-diagnostics";

interface PendingSteer {
  identity: object;
  turnId: string;
  request: TurnSteerRequest;
  fallback: TurnStartRequest;
}

interface TurnCommandsOptions {
  onTurnTerminal?(threadId: string, turnId: string): void;
  upsertThread(thread: ThreadResource, activate?: boolean): void;
}

export class TurnCommands {
  #confirmationEpoch: object = {};
  #discardedGuidanceSequence = 0;
  readonly #pendingPrewarms = new Map<string, Promise<void>>();
  readonly #pendingCompactions = new Map<string, Promise<void>>();
  readonly #pendingSteers = new Map<string, PendingSteer[]>();
  readonly #resubmitSteersAfterInterrupt = new Map<string, object>();
  readonly #terminalConfirmations = new Map<string, object>();
  readonly #completedInteractions = new Set<string>();

  constructor(
    private readonly context: CommandContext,
    private readonly options: TurnCommandsOptions,
  ) {}

  invalidate(): void {
    this.#confirmationEpoch = {};
    this.#pendingPrewarms.clear();
    this.#pendingCompactions.clear();
    // Guidance that was sent but never seen in the thread cannot be resubmitted here: a lost
    // response does not prove the Runtime skipped it. Hand each draft back to the customer with the
    // exact request it would resend, instead of losing the message without a trace.
    const discarded = [...this.#pendingSteers.entries()].flatMap(([threadId, pending]) =>
      pending.map((candidate) => ({
        id: `discarded-guidance-${threadId}-${++this.#discardedGuidanceSequence}`,
        threadId,
        prompt: candidate.request.prompt,
        request: candidate.fallback,
      })));
    this.#pendingSteers.clear();
    this.#resubmitSteersAfterInterrupt.clear();
    this.#terminalConfirmations.clear();
    this.#completedInteractions.clear();
    this.context.store.setState((state) => ({
      compactingThreadIds: {},
      discardedGuidanceRevision: state.discardedGuidanceRevision
        + (discarded.length > 0 ? 1 : 0),
      discardedGuidance: discarded.length > 0
        ? [...state.discardedGuidance, ...discarded].slice(-DISCARDED_GUIDANCE_MEMORY)
        : state.discardedGuidance,
    }));
  }

  /** The customer chose to send this guidance again; it leaves the list only once that succeeds. */
  async resendDiscardedGuidance(id: string): Promise<void> {
    const entry = this.context.store.getState().discardedGuidance
      .find((candidate) => candidate.id === id);
    if (!entry) return;
    await this.startTurn(entry.threadId, entry.request);
    this.#forgetDiscardedGuidance(id);
  }

  /** The customer decided this guidance is not worth resending. */
  dismissDiscardedGuidance(id: string): void {
    this.#forgetDiscardedGuidance(id);
  }

  #forgetDiscardedGuidance(id: string): void {
    this.context.store.setState((state) => ({
      discardedGuidance: state.discardedGuidance.filter((candidate) => candidate.id !== id),
    }));
  }

  prewarmCapabilities(skills: SkillReference[]): Promise<void> {
    if (skills.length === 0) return Promise.resolve();
    const exactSet = [...skills]
      .sort((left, right) =>
        `${left.id}\0${left.version}`.localeCompare(
          `${right.id}\0${right.version}`,
        ))
      .map((skill) => `${skill.id}@${skill.version}`)
      .join("|");
    const scope = `capabilities.prewarm:${exactSet}`;
    const pending = this.#pendingPrewarms.get(scope);
    if (pending) return pending;
    let operation!: Promise<void>;
    operation = this.#mutation(
      scope,
      "prewarm",
      (requestId) =>
        this.context.client.prewarmCapabilities(skills, requestId),
    )
      .then(() => undefined)
      .finally(() => {
        if (this.#pendingPrewarms.get(scope) === operation) {
          this.#pendingPrewarms.delete(scope);
        }
      });
    this.#pendingPrewarms.set(scope, operation);
    return operation;
  }

  async startTurn(
    threadId: string,
    request: TurnStartRequest,
    options: { publishError?: boolean } = {},
  ): Promise<TurnStartResource> {
    if (this.context.store.getState().placementMovingThreadIds[threadId]) {
      return Promise.reject(new LocalApiError(409, {
        code: "placement_move_pending",
        message: "The primary workspace is still changing.",
        action: "Wait for the placement move to finish, then retry.",
      }));
    }
    const started = await this.#mutation(
      `turn.start:${threadId}`,
      "turn",
      (requestId) =>
        this.context.client.startTurn(threadId, request, requestId),
      options.publishError,
      opaqueMutationIntent(request),
    );
    if (started.input) {
      this.context.store.setState((state) => {
        const thread = state.threads[started.threadId];
        if (!thread) return state;
        const existing = thread.turns.find((turn) => turn.id === started.turnId);
        const turn: TurnResource = existing
          ? { ...existing, input: started.input }
          : {
              id: started.turnId,
              state: "inProgress",
              items: [],
              input: started.input,
            };
        return {
          threads: {
            ...state.threads,
            [thread.id]: {
              ...thread,
              turns: existing
                ? thread.turns.map((candidate) =>
                    candidate.id === turn.id ? turn : candidate)
                : [...thread.turns, turn],
            },
          },
        };
      });
    }
    return started;
  }

  async steerTurn(
    threadId: string,
    turnId: string,
    request: TurnSteerRequest,
    fallback: TurnStartRequest,
  ): Promise<void> {
    const scope = `turn.steer:${threadId}:${turnId}`;
    const pending: PendingSteer = {
      identity: {},
      turnId,
      request,
      fallback,
    };
    this.#pendingSteers.set(threadId, [
      ...(this.#pendingSteers.get(threadId) ?? []),
      pending,
    ]);
    return this.#mutation(
      scope,
      "steer",
      (requestId) =>
        this.context.client.steerTurn(
          threadId,
          turnId,
          request,
          requestId,
        ),
      publishUnlessTurnNoActive,
      opaqueMutationIntent([request, fallback]),
    ).catch((error: unknown) => {
      this.#removePendingSteers(
        threadId,
        (candidate) => candidate.identity === pending.identity,
      );
      if (isTurnNoActive(error)) this.context.mutations.forgetIntentFamily(scope);
      throw error;
    });
  }

  async guideTurn(
    threadId: string,
    turnId: string,
    replacement: TurnStartRequest,
  ): Promise<void> {
    try {
      await this.steerTurn(
        threadId,
        turnId,
        { prompt: replacement.prompt },
        replacement,
      );
    } catch (error) {
      if (!isTurnNoActive(error)) throw error;
      await this.startTurn(threadId, replacement);
    }
  }

  compactThread(threadId: string): Promise<void> {
    const pending = this.#pendingCompactions.get(threadId);
    if (pending) return pending;
    if (this.context.store.getState().compactingThreadIds[threadId]) {
      return Promise.resolve();
    }
    this.context.store.setState((state) => ({
      compactingThreadIds: {
        ...state.compactingThreadIds,
        [threadId]: true,
      },
    }));
    let operation!: Promise<void>;
    operation = this.#mutation(
      `thread.compact:${threadId}`,
      "compact",
      (requestId) =>
        this.context.client.compactThread(threadId, requestId),
    )
      .catch((error: unknown) => {
        if (this.#pendingCompactions.get(threadId) === operation) {
          this.#clearCompacting(threadId);
        }
        throw error;
      })
      .finally(() => {
        if (this.#pendingCompactions.get(threadId) === operation) {
          this.#pendingCompactions.delete(threadId);
        }
      });
    this.#pendingCompactions.set(threadId, operation);
    return operation;
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    const key = pendingInterruptKey(threadId, turnId);
    const scope = `turn.interrupt:${threadId}:${turnId}`;
    const interruptOwner = {};
    this.#resubmitSteersAfterInterrupt.set(key, interruptOwner);
    try {
      await this.#mutation(
        scope,
        "interrupt",
        (requestId) =>
          this.context.client.interruptTurn(
            threadId,
            turnId,
            requestId,
          ),
        publishUnlessTurnNoActive,
      );
    } catch (error) {
      if (this.#resubmitSteersAfterInterrupt.get(key) === interruptOwner) {
        this.#resubmitSteersAfterInterrupt.delete(key);
      }
      if (isTurnNoActive(error)) {
        this.context.mutations.forgetIntentFamily(scope);
        const confirmationEpoch = this.#confirmationEpoch;
        const authority = this.context.mutations.captureAuthority();
        const thread = (await this.context.client.readThreadHistory(threadId)).thread;
        if (
          confirmationEpoch !== this.#confirmationEpoch
          || !this.context.mutations.authorityIsCurrent(authority)
        ) throw new MutationAuthorityChangedError();
        this.options.upsertThread(thread, false);
        const turn = thread.turns.find((candidate) => candidate.id === turnId);
        if (turn && turn.state !== "inProgress") this.options.onTurnTerminal?.(threadId, turnId);
        return;
      }
      throw error;
    }
    this.context.store.setState((state) => {
      const thread = state.threads[threadId];
      if (!thread) return state;
      const turns = thread.turns.map((turn) =>
        turn.id === turnId && turn.state === "inProgress"
          ? { ...turn, state: "interrupted" as const }
          : turn);
      return {
        threads: {
          ...state.threads,
          [threadId]: { ...thread, turns },
        },
      };
    });
    this.options.onTurnTerminal?.(threadId, turnId);
  }

  async respondToInteraction(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void> {
    if (this.#completedInteractions.has(interaction.id)) {
      throw new LocalApiError(409, {
        code: "interaction_not_pending",
        message: "The interaction is no longer pending.",
        action: "Refresh the current conversation state.",
      });
    }
    await this.#mutation(
      `interaction:${interaction.id}`,
      "interaction",
      (requestId) =>
        this.context.client.respondToInteraction(
          interaction.id,
          response,
          requestId,
        ),
      true,
      opaqueMutationIntent(response),
    );
    this.#completedInteractions.add(interaction.id);
    this.context.store.setState((state) => {
      const interactions = { ...state.interactions };
      delete interactions[interaction.id];
      return { interactions };
    });
  }

  clearCompletedInteractions(): void {
    this.#completedInteractions.clear();
  }

  reactToTurnLifecycle(thread: ThreadResource | undefined): void {
    if (!thread) return;
    this.#acknowledgePendingSteers(thread);
    for (const turn of thread.turns) {
      const key = pendingInterruptKey(thread.id, turn.id);
      if (
        turn.state !== "interrupted"
        || !this.#resubmitSteersAfterInterrupt.has(key)
      ) continue;
      this.#resubmitSteersAfterInterrupt.delete(key);
      void this.#resubmitPendingSteers(thread.id, turn.id)
        .catch(recordFailureHandler("turn.resubmit"));
    }
    this.#scheduleTerminalConfirmation(thread);
  }

  #acknowledgePendingSteers(thread: ThreadResource): void {
    const pending = this.#pendingSteers.get(thread.id);
    if (!pending?.length) return;
    const committed = new Map<string, number>();
    for (const turn of thread.turns) {
      for (const item of turn.items) {
        if (item.kind !== "userMessage" || !item.text) continue;
        const key = `${turn.id}\0${item.text}`;
        committed.set(key, (committed.get(key) ?? 0) + 1);
      }
    }
    this.#removePendingSteers(thread.id, (candidate) => {
      const key = `${candidate.turnId}\0${candidate.request.prompt}`;
      const count = committed.get(key) ?? 0;
      if (count === 0) return false;
      committed.set(key, count - 1);
      return true;
    });
  }

  #scheduleTerminalConfirmation(thread: ThreadResource, delayMs = 100): void {
    const candidate = thread.turns.find(isUnconfirmedTerminalTurn);
    if (!candidate) return;
    const key = pendingInterruptKey(thread.id, candidate.id);
    if (this.#terminalConfirmations.has(key)) return;
    const confirmationOwner = {};
    this.#terminalConfirmations.set(key, confirmationOwner);
    const confirmationEpoch = this.#confirmationEpoch;
    const authority = this.context.mutations.captureAuthority();
    globalThis.setTimeout(() => {
      let retryWith: ThreadResource | null = null;
      void this.context.client.readThreadHistory(thread.id)
        .then(({ thread: authoritative }) => {
          if (
            confirmationEpoch !== this.#confirmationEpoch
            || !this.context.mutations.authorityIsCurrent(authority)
          ) return;
          const current = this.context.store.getState().threads[thread.id]
            ?.turns.find((turn) => turn.id === candidate.id);
          if (!isUnconfirmedTerminalTurn(current)) return;
          this.options.upsertThread(authoritative, false);
          if (
            this.context.store.getState().activeThreadId === authoritative.id
            && hasUnconfirmedTerminalTurn(authoritative)
          ) retryWith = authoritative;
        })
        .catch(recordFailureHandler("local-api.readThreadHistory"))
        .finally(() => {
          if (this.#terminalConfirmations.get(key) === confirmationOwner) {
            this.#terminalConfirmations.delete(key);
          }
          if (retryWith) this.#scheduleTerminalConfirmation(retryWith, 500);
        });
    }, delayMs);
  }

  async #resubmitPendingSteers(
    threadId: string,
    turnId: string,
  ): Promise<void> {
    const operationEpoch = this.#confirmationEpoch;
    const authority = this.context.mutations.captureAuthority();
    const pending = (this.#pendingSteers.get(threadId) ?? [])
      .filter((candidate) => candidate.turnId === turnId);
    if (pending.length === 0) return;
    this.#removePendingSteers(
      threadId,
      (candidate) => candidate.turnId === turnId,
    );
    const [first, ...rest] = pending;
    if (!first) return;
    const fallback: TurnStartRequest = {
      ...first.fallback,
      prompt: [first, ...rest]
        .map((candidate) => candidate.fallback.prompt)
        .join("\n"),
    };
    try {
      await this.startTurn(threadId, fallback);
    } catch (error) {
      if (
        operationEpoch === this.#confirmationEpoch
        && this.context.mutations.authorityIsCurrent(authority)
      ) {
        this.#pendingSteers.set(threadId, [
          ...pending,
          ...(this.#pendingSteers.get(threadId) ?? []),
        ]);
      }
      throw error;
    }
  }

  #removePendingSteers(
    threadId: string,
    predicate: (candidate: PendingSteer) => boolean,
  ): void {
    const remaining = (this.#pendingSteers.get(threadId) ?? [])
      .filter((candidate) => !predicate(candidate));
    if (remaining.length > 0) {
      this.#pendingSteers.set(threadId, remaining);
    } else {
      this.#pendingSteers.delete(threadId);
    }
  }

  #clearCompacting(threadId: string): void {
    this.context.store.setState((state) => {
      const compactingThreadIds = { ...state.compactingThreadIds };
      delete compactingThreadIds[threadId];
      return { compactingThreadIds };
    });
  }

  #mutation<T>(
    scope: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    publishError: boolean | ((error: unknown) => boolean) = true,
    intent = scope,
  ): Promise<T> {
    return this.context.mutations.intentMutation({
      family: scope,
      intent,
      prefix,
      operation,
      publishError,
    });
  }
}

function pendingInterruptKey(threadId: string, turnId: string): string {
  return `${threadId}\0${turnId}`;
}

function isTurnNoActive(error: unknown): boolean {
  return error instanceof LocalApiError && error.code === "turn_no_active";
}

function publishUnlessTurnNoActive(error: unknown): boolean {
  return !isTurnNoActive(error);
}

function hasUnconfirmedTerminalTurn(thread: ThreadResource): boolean {
  return thread.turns.some(isUnconfirmedTerminalTurn);
}

function isUnconfirmedTerminalTurn(
  turn: TurnResource | undefined,
): boolean {
  if (turn?.state !== "inProgress") return false;
  const last = turn.items.at(-1);
  return last?.kind === "agentMessage" && last.state === "completed";
}
