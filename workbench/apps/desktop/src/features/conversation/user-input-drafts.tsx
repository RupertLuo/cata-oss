// Boundary: ephemeral Renderer drafts for native input requests, never execution or authorization state.
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
} from "react";
import type { PendingInteraction } from "../../local-backend/contracts";

export interface UserInputDraft {
  answers: Record<string, string>;
  other: Record<string, string>;
  questionIndex: number;
}

function identity(request: PendingInteraction): string {
  return JSON.stringify([
    request.id,
    request.threadId,
    request.turnId,
    request.itemId,
    request.expiresAtMs,
    request.questions,
  ]);
}

export class UserInputDraftRegistry {
  #pending = new Set<string>();
  #drafts = new Map<string, UserInputDraft>();

  constructor(readonly scopeKey = "standalone") {}

  retain(requests: readonly PendingInteraction[]): void {
    this.#pending = new Set(
      requests
        .filter(
          (request) =>
            request.kind === "userInput" && request.expiresAtMs > Date.now(),
        )
        .map(identity),
    );
    for (const key of this.#drafts.keys()) {
      if (!this.#pending.has(key)) this.#drafts.delete(key);
    }
  }

  read(request: PendingInteraction): UserInputDraft | undefined {
    if (request.expiresAtMs <= Date.now()) {
      this.discard(request);
      return undefined;
    }
    const draft = this.#drafts.get(identity(request));
    return draft ? structuredClone(draft) : undefined;
  }

  write(request: PendingInteraction, draft: UserInputDraft): void {
    const key = identity(request);
    if (!this.#pending.has(key) || request.expiresAtMs <= Date.now()) return;
    const safe: UserInputDraft = {
      answers: {},
      other: {},
      questionIndex: draft.questionIndex,
    };
    for (const question of request.questions ?? []) {
      // Secrets remain inside the mounted input only, not in a cross-task draft registry.
      if (question.isSecret) continue;
      if (draft.answers[question.id] !== undefined)
        safe.answers[question.id] = draft.answers[question.id];
      if (draft.other[question.id] !== undefined)
        safe.other[question.id] = draft.other[question.id];
    }
    this.#drafts.set(key, safe);
  }

  discard(request: PendingInteraction): void {
    const key = identity(request);
    this.#drafts.delete(key);
    this.#pending.delete(key);
  }
}

const DraftContext = createContext<UserInputDraftRegistry | null>(null);

export function UserInputDraftProvider({
  scopeKey,
  requests,
  children,
}: {
  scopeKey: string;
  requests: readonly PendingInteraction[];
  children: ReactNode;
}) {
  const registry = useMemo(
    () => new UserInputDraftRegistry(scopeKey),
    [scopeKey],
  );
  useLayoutEffect(() => {
    registry.retain(requests);
  }, [registry, requests]);
  useLayoutEffect(
    () => () => {
      registry.retain([]);
    },
    [registry],
  );
  return (
    <DraftContext.Provider value={registry}>{children}</DraftContext.Provider>
  );
}

export function useUserInputDraftRegistry() {
  return useContext(DraftContext);
}
