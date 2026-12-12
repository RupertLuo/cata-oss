import type {
  PlacementResource,
  PlacementTarget,
  ThreadResource,
  TurnStartRequest,
  TurnStartResource,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import {
  HistoryRerunPlanningError,
  HistoryRerunWorkflowError,
  planHistoryRerun,
} from "../domain/history-rerun";
import type {
  HistoryRerunStatus,
  WorkbenchState,
} from "../workbench-store";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { MutationAuthorityChangedError } from "./mutation-coordinator";

interface ThreadHistoryOptions {
  upsertThread(thread: ThreadResource, activate?: boolean): void;
  readThread(threadId: string): Promise<ThreadResource>;
  startTurn(
    threadId: string,
    request: TurnStartRequest,
  ): Promise<TurnStartResource>;
  movePlacement(
    threadId: string,
    target: PlacementTarget,
  ): Promise<PlacementResource>;
}

export class ThreadHistoryCommands {
  #workflowEpoch: object = {};
  readonly #pendingReruns = new Map<string, object>();
  readonly #publishedFailures = new Map<string, AppFailure>();

  constructor(
    private readonly context: CommandContext,
    private readonly options: ThreadHistoryOptions,
  ) {}

  forkThread(
    threadId: string,
    lastTurnId?: string,
  ): Promise<ThreadResource> {
    return this.#forkThread(threadId, lastTurnId);
  }

  invalidate(): void {
    this.#workflowEpoch = {};
    this.#pendingReruns.clear();
    this.#publishedFailures.clear();
    this.context.store.setState({ historyRerunBySource: {} });
  }

  async rerunFromMessage(
    threadId: string,
    itemId: string,
    replacementPrompt?: string,
  ): Promise<{ thread: ThreadResource; turn: TurnStartResource }> {
    const workflowEpoch = this.#workflowEpoch;
    const authority = this.context.mutations.captureAuthority();
    const assertCurrent = () => {
      if (
        workflowEpoch !== this.#workflowEpoch
        || !this.context.mutations.authorityIsCurrent(authority)
      ) throw new MutationAuthorityChangedError();
    };
    if (this.#pendingReruns.has(threadId)) {
      const error = new HistoryRerunWorkflowError(
        "history_rerun_in_progress",
        "A historical rerun is already in progress for this thread.",
      );
      const failure = this.#publishFailure(threadId, error);
      this.#setStatus(threadId, {
        ...(this.context.store.getState().historyRerunBySource[threadId]
          ?? { phase: "forking" }),
        noticeFailure: failure,
      });
      throw error;
    }
    const source = this.context.store.getState().threads[threadId];
    if (!source) {
      const error = new HistoryRerunWorkflowError(
        "history_message_not_found",
        "The source thread is no longer available.",
      );
      const failure = this.#publishFailure(threadId, error);
      this.#setStatus(threadId, { phase: "forking", failure });
      throw error;
    }
    let plan: ReturnType<typeof planHistoryRerun>;
    let prompt: string;
    try {
      plan = planHistoryRerun(source, itemId);
      prompt = replacementPrompt ?? plan.originalPrompt;
      if (!prompt.trim()) {
        throw new HistoryRerunPlanningError(
          "history_message_invalid",
          "The replacement message cannot be blank.",
        );
      }
    } catch (error) {
      if (error instanceof MutationAuthorityChangedError) throw error;
      const failure = this.#publishFailure(threadId, error);
      this.#setStatus(threadId, { phase: "forking", failure });
      throw error;
    }

    const workflowOwner = {};
    this.#pendingReruns.set(threadId, workflowOwner);
    let phase: HistoryRerunStatus["phase"] = "forking";
    let forkThreadId: string | undefined;
    this.#setStatus(threadId, { phase });
    try {
      let fork = await this.#forkThread(
        threadId,
        plan.predecessorTurnId ?? undefined,
        (created) => {
          forkThreadId = created.id;
          this.#setStatus(threadId, { forkThreadId, phase });
        },
        false,
      );
      assertCurrent();
      if (plan.firstTurn) {
        phase = "reading";
        this.#setStatus(threadId, { forkThreadId: fork.id, phase });
        const authoritativeFork =
          await this.options.readThread(fork.id);
        assertCurrent();
        if (
          authoritativeFork.turns.some(
            (turn) => turn.state === "inProgress",
          )
        ) {
          throw new HistoryRerunWorkflowError(
            "history_fork_not_resettable",
            "The new fork still contains an in-progress Turn and was retained without modification.",
          );
        }
        if (authoritativeFork.turns.length > 0) {
          phase = "resetting";
          this.#setStatus(threadId, {
            forkThreadId: fork.id,
            phase,
          });
          fork = await this.#mutation(
            `thread.rollback:${fork.id}`,
            "thread-rollback",
            (requestId) => this.context.client.rollbackThread(
              fork.id,
              { numTurns: authoritativeFork.turns.length },
              requestId,
            ),
            false,
            String(authoritativeFork.turns.length),
          );
          assertCurrent();
          this.options.upsertThread(fork, true);
        } else {
          fork = authoritativeFork;
        }
      }
      phase = "starting";
      assertCurrent();
      this.#setStatus(threadId, { forkThreadId: fork.id, phase });
      const turn = await this.options.startTurn(fork.id, {
        prompt,
        explicitSkills: [],
        externalCapabilities: [],
      });
      assertCurrent();
      this.#clearStatus(threadId);
      this.#clearFailure(threadId);
      return { thread: fork, turn };
    } catch (error) {
      if (error instanceof MutationAuthorityChangedError) throw error;
      const failure = this.#publishFailure(threadId, error);
      this.#setStatus(threadId, {
        forkThreadId,
        phase,
        failure,
      });
      throw error;
    } finally {
      if (this.#pendingReruns.get(threadId) === workflowOwner) {
        this.#pendingReruns.delete(threadId);
      }
    }
  }

  async rollbackLastTurn(threadId: string): Promise<ThreadResource> {
    const thread = await this.#mutation(
      `thread.rollback:${threadId}`,
      "thread-rollback",
      (requestId) =>
        this.context.client.rollbackThread(
          threadId,
          { numTurns: 1 },
          requestId,
        ),
      true,
      "1",
    );
    this.context.store.setState((state) => {
      const threadHistoryByThread = { ...state.threadHistoryByThread };
      delete threadHistoryByThread[threadId];
      return { threadHistoryByThread };
    });
    this.options.upsertThread(thread, false);
    return thread;
  }

  async #forkThread(
    threadId: string,
    lastTurnId?: string,
    onCreated?: (thread: ThreadResource) => void,
    publishError = true,
  ): Promise<ThreadResource> {
    const thread = await this.#mutation(
      `thread.fork:${threadId}`,
      "thread-fork",
      (requestId) => this.context.client.forkThread(
        threadId,
        lastTurnId === undefined ? {} : { lastTurnId },
        requestId,
      ),
      publishError,
      lastTurnId ?? "head",
    );
    onCreated?.(thread);
    this.options.upsertThread(thread, true);
    const sourcePlacement =
      this.context.store.getState().placements[threadId];
    if (sourcePlacement) {
      await this.options.movePlacement(thread.id, sourcePlacement.target);
    }
    return thread;
  }

  #setStatus(
    sourceThreadId: string,
    status: WorkbenchState["historyRerunBySource"][string],
  ): void {
    this.context.store.setState((state) => ({
      historyRerunBySource: {
        ...state.historyRerunBySource,
        [sourceThreadId]: status,
      },
    }));
  }

  #clearStatus(sourceThreadId: string): void {
    this.context.store.setState((state) => {
      const historyRerunBySource = { ...state.historyRerunBySource };
      delete historyRerunBySource[sourceThreadId];
      return { historyRerunBySource };
    });
  }

  #publishFailure(sourceThreadId: string, error: unknown): AppFailure {
    const failure = toCommandFailure(error, {
      code: "history_rerun_failed",
      message: "The historical rerun could not be completed.",
      action: "Review the retained fork and retry from the source conversation.",
    });
    this.#publishedFailures.set(sourceThreadId, failure);
    return failure;
  }

  #clearFailure(sourceThreadId: string): void {
    this.#publishedFailures.delete(sourceThreadId);
  }

  #mutation<T>(
    scope: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    publishError = true,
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
