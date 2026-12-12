// Boundary: Workbench Renderer preference state; never owns authoritative Thread lifecycle state.

import type { ThreadResource } from "../../local-backend/contracts";
import { accountScopedStorageKey } from "../../platform/account-scoped-storage";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

const STORAGE_KEY = "catalyst.thread-completion-read.v1";

export interface ThreadReadState {
  initialized: true;
  readCompletedAtByThread: Record<string, number>;
}

export function readThreadReadState(
  threads: Record<string, ThreadResource>,
  accountId: string | null | undefined,
  storage: Pick<Storage, "getItem"> = localStorage,
): ThreadReadState {
  const storageKey = accountScopedStorageKey(STORAGE_KEY, accountId);
  const stored = storageKey ? storage.getItem(storageKey) : null;
  if (stored) {
    try {
      const parsed = JSON.parse(stored) as Partial<ThreadReadState>;
      if (parsed.initialized === true && validReadMap(parsed.readCompletedAtByThread)) {
        return { initialized: true, readCompletedAtByThread: parsed.readCompletedAtByThread };
      }
    } catch (error) {
      // error-policy: best-effort unread-state restoration cannot change conversation history
      recordBestEffortFailure("workspace.thread-read-state.read", error);
    }
  }
  return {
    initialized: true,
    readCompletedAtByThread: Object.fromEntries(
      Object.values(threads).flatMap((thread) => {
        const completedAt = latestCompletedAt(thread);
        return completedAt === null ? [] : [[thread.id, completedAt]];
      }),
    ),
  };
}

export function unreadCompletedThreadIds(
  threads: Record<string, ThreadResource>,
  state: ThreadReadState,
): ReadonlySet<string> {
  return new Set(Object.values(threads).flatMap((thread) => {
    const completedAt = latestCompletedAt(thread);
    return completedAt !== null
      && completedAt > (state.readCompletedAtByThread[thread.id] ?? 0)
      ? [thread.id]
      : [];
  }));
}

export function markThreadCompletionRead(
  state: ThreadReadState,
  thread: ThreadResource | undefined,
): ThreadReadState {
  if (!thread) return state;
  const completedAt = latestCompletedAt(thread);
  if (completedAt === null || state.readCompletedAtByThread[thread.id] === completedAt) return state;
  return {
    initialized: true,
    readCompletedAtByThread: {
      ...state.readCompletedAtByThread,
      [thread.id]: completedAt,
    },
  };
}

export function storeThreadReadState(
  state: ThreadReadState,
  accountId: string | null | undefined,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  const storageKey = accountScopedStorageKey(STORAGE_KEY, accountId);
  if (!storageKey) return;
  storage.setItem(storageKey, JSON.stringify(state));
}

export function latestCompletedAt(thread: ThreadResource): number | null {
  let latest: number | null = null;
  for (const turn of thread.turns) {
    if (turn.state !== "completed" || turn.completedAt === undefined) continue;
    latest = latest === null ? turn.completedAt : Math.max(latest, turn.completedAt);
  }
  return latest;
}

function validReadMap(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).every(([threadId, completedAt]) => (
    threadId.length > 0 && typeof completedAt === "number" && Number.isFinite(completedAt)
  ));
}
