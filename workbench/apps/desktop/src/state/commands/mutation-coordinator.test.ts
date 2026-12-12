import { describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../workbench-store";
import {
  MutationAuthorityChangedError,
  MutationCoordinator,
} from "./mutation-coordinator";

describe("MutationCoordinator", () => {
  it("retains a failed scope request ID until success", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(
      createWorkbenchStore(),
      requestId,
    );
    const seen: string[] = [];
    const operation = vi.fn(async (id: string) => {
      seen.push(id);
      if (seen.length < 3) throw new Error("uncertain");
      return "ok";
    });

    await expect(coordinator.mutation({
      scope: "thread.rename:thread-1",
      prefix: "thread-rename",
      operation,
    })).rejects.toThrow("uncertain");
    await expect(coordinator.mutation({
      scope: "thread.rename:thread-1",
      prefix: "thread-rename",
      operation,
    })).rejects.toThrow("uncertain");
    await expect(coordinator.mutation({
      scope: "thread.rename:thread-1",
      prefix: "thread-rename",
      operation,
    })).resolves.toBe("ok");
    await coordinator.mutation({
      scope: "thread.rename:thread-1",
      prefix: "thread-rename",
      operation,
    });

    expect(seen).toEqual([
      "thread-rename-1",
      "thread-rename-1",
      "thread-rename-1",
      "thread-rename-2",
    ]);
  });

  it("releases an ID rejected for a payload mismatch", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(createWorkbenchStore(), requestId);
    const seen: string[] = [];
    const operation = vi.fn(async (id: string) => {
      seen.push(id);
      if (seen.length === 1) {
        throw new LocalApiError(409, {
          code: "idempotency_fingerprint_mismatch",
          message: "The request payload changed.",
        });
      }
      return "ok";
    });

    await expect(coordinator.mutation({ scope: "rename", prefix: "rename", operation }))
      .rejects.toMatchObject({ code: "idempotency_fingerprint_mismatch" });
    await expect(coordinator.mutation({ scope: "rename", prefix: "rename", operation }))
      .resolves.toBe("ok");
    expect(seen).toEqual(["rename-1", "rename-2"]);
  });

  it("blocks an unresolved mutation until its scope is reconciled", async () => {
    const expected = new LocalApiError(500, {
      code: "idempotency_state_lost",
      message: "The mutation result must be reconciled.",
    });
    const operation = vi.fn()
      .mockRejectedValueOnce(expected)
      .mockResolvedValueOnce("ok");
    const coordinator = new MutationCoordinator(createWorkbenchStore(), () => "request-1");

    await expect(coordinator.mutation({ scope: "create", prefix: "create", operation }))
      .rejects.toBe(expected);
    await expect(coordinator.mutation({ scope: "create", prefix: "create", operation }))
      .rejects.toBe(expected);
    expect(operation).toHaveBeenCalledTimes(1);

    coordinator.reconcileIntentFamily("create");
    await expect(coordinator.mutation({ scope: "create", prefix: "create", operation }))
      .resolves.toBe("ok");
  });

  it("does not let a changed intent bypass family reconciliation", async () => {
    const expected = new LocalApiError(500, {
      code: "idempotency_state_lost",
      message: "The mutation result must be reconciled.",
    });
    const operation = vi.fn().mockRejectedValue(expected);
    const coordinator = new MutationCoordinator(createWorkbenchStore(), () => "request-1");

    await expect(coordinator.intentMutation({
      family: "automation:new",
      intent: "draft-a",
      prefix: "automation",
      operation,
    })).rejects.toBe(expected);
    await expect(coordinator.intentMutation({
      family: "automation:new",
      intent: "draft-b",
      prefix: "automation",
      operation,
    })).rejects.toBe(expected);
    expect(operation).toHaveBeenCalledOnce();
  });

  it("does not revive a historical request ID after intent A to B to A", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(
      createWorkbenchStore(),
      requestId,
    );
    const seen: string[] = [];
    const run = (intent: string) => coordinator.intentMutation({
      family: "thread.model:thread-1",
      intent,
      prefix: "thread-model",
      operation: async (id) => {
        seen.push(id);
        throw new Error("uncertain");
      },
    });

    await expect(run("model-a")).rejects.toThrow("uncertain");
    await expect(run("model-b")).rejects.toThrow("uncertain");
    await expect(run("model-a")).rejects.toThrow("uncertain");

    expect(seen).toEqual([
      "thread-model-1",
      "thread-model-2",
      "thread-model-3",
    ]);
  });

  it("does not reuse pending request IDs after authority A to B to A", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(
      createWorkbenchStore(),
      requestId,
    );
    const seen: string[] = [];
    const run = () => coordinator.mutation({
      scope: "thread.rename:thread-1",
      prefix: "thread-rename",
      operation: async (id) => {
        seen.push(id);
        throw new Error("uncertain");
      },
    });

    await expect(run()).rejects.toThrow("uncertain");
    coordinator.invalidateAuthority();
    await expect(run()).rejects.toThrow("uncertain");
    coordinator.invalidateAuthority();
    await expect(run()).rejects.toThrow("uncertain");

    expect(seen).toEqual([
      "thread-rename-1",
      "thread-rename-2",
      "thread-rename-3",
    ]);
  });

  it("clears an owned failure when a new intent supersedes it", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    await expect(coordinator.intentMutation({
      family: "thread.model:thread-1",
      intent: "model-a",
      prefix: "thread-model",
      operation: async () => { throw new Error("model A failed"); },
    })).rejects.toThrow("model A failed");
    expect(store.getState().failure).not.toBeNull();

    await expect(coordinator.intentMutation({
      family: "thread.model:thread-1",
      intent: "model-b",
      prefix: "thread-model",
      operation: async () => "ok",
    })).resolves.toBe("ok");

    expect(store.getState().failure).toBeNull();
  });

  it("clears only the owned failure when forgetting a scope", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    await expect(coordinator.mutation({
      scope: "credential:deepseek",
      prefix: "credential",
      operation: async () => { throw new Error("credential failed"); },
    })).rejects.toThrow("credential failed");
    expect(store.getState().failure).not.toBeNull();

    coordinator.forgetScope("credential:deepseek");
    expect(store.getState().failure).toBeNull();

    const unrelated = {
      status: 503, code: "unrelated", message: "Unrelated.", action: null,
      retryable: null, diagnostic: null,
    };
    store.setState({ failure: unrelated });
    coordinator.forgetScope("credential:deepseek");
    expect(store.getState().failure).toBe(unrelated);
  });

  it("does not publish an older in-flight intent failure", async () => {
    let rejectOlder!: (reason: unknown) => void;
    const older = new Promise<string>((_resolve, reject) => {
      rejectOlder = reject;
    });
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, (prefix) => prefix);
    const staleFailure = new LocalApiError(503, {
      code: "stale_intent_failed",
      message: "Old intent failed.",
    });
    const run = (intent: string, operation: () => Promise<string>) =>
      coordinator.intentMutation({
        family: "thread.model:thread-1",
        intent,
        prefix: "thread-model",
        operation,
      });

    const stale = run("model-a", () => older);
    await expect(run("model-b", async () => "ok")).resolves.toBe("ok");
    rejectOlder(staleFailure);
    await expect(stale).rejects.toMatchObject({ cause: staleFailure });

    expect(store.getState().failure).toBeNull();
  });

  it("coalesces concurrent calls for the same intent scope", async () => {
    const coordinator = new MutationCoordinator(createWorkbenchStore(), () => "request-1");
    const pending = deferred<string>();
    const firstOperation = vi.fn(() => pending.promise);
    const secondOperation = vi.fn(async () => "unexpected");

    const first = coordinator.mutation({
      scope: "same",
      prefix: "same",
      operation: firstOperation,
    });
    const second = coordinator.mutation({
      scope: "same",
      prefix: "same",
      operation: secondOperation,
    });

    expect(second).toBe(first);
    expect(firstOperation).toHaveBeenCalledOnce();
    expect(secondOperation).not.toHaveBeenCalled();
    pending.resolve("ok");
    await expect(Promise.all([first, second])).resolves.toEqual(["ok", "ok"]);
  });

  it("invalidates in-flight authority before an old failure settles", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    const pending = deferred<string>();
    const staleFailure = new LocalApiError(503, {
      code: "old_authority_failed",
      message: "Old authority failed.",
    });
    const result = coordinator.mutation({
      scope: "authority",
      prefix: "authority",
      operation: () => pending.promise,
    });

    coordinator.invalidateAuthority();
    store.setState({
      failure: {
        status: 503,
        code: "new_authority_failed",
        message: "New authority failed.",
        action: null,
        retryable: true,
        diagnostic: null,
      },
    });
    pending.reject(staleFailure);
    await expect(result).rejects.toMatchObject({ cause: staleFailure });

    expect(store.getState().failure?.code).toBe("new_authority_failed");
  });

  it("rejects an old successful result after authority invalidation", async () => {
    const coordinator = new MutationCoordinator(
      createWorkbenchStore(),
      () => "request-1",
    );
    const pending = deferred<string>();
    const result = coordinator.mutation({
      scope: "authority-success",
      prefix: "authority",
      operation: () => pending.promise,
    });

    coordinator.invalidateAuthority();
    pending.resolve("stale");

    await expect(result).rejects.toBeInstanceOf(MutationAuthorityChangedError);
  });

  it("preserves an uncertain request ID across publication-only resync", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(createWorkbenchStore(), requestId);
    const pending = deferred<string>();
    const first = coordinator.mutation({
      scope: "thread.start",
      prefix: "thread",
      operation: () => pending.promise,
    });

    coordinator.invalidatePublicationAuthority();
    pending.reject(new Error("connection reset"));
    await expect(first).rejects.toBeInstanceOf(MutationAuthorityChangedError);

    const seen: string[] = [];
    await coordinator.mutation({
      scope: "thread.start",
      prefix: "thread",
      operation: async (id) => { seen.push(id); return "ok"; },
    });
    expect(seen).toEqual(["thread-1"]);
  });

  it("clears only its owned root failure when authority is invalidated", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    await expect(coordinator.mutation({
      scope: "retry",
      prefix: "retry",
      operation: async () => { throw new Error("failed"); },
    })).rejects.toThrow("failed");
    expect(store.getState().failure).not.toBeNull();

    coordinator.invalidateAuthority();
    expect(store.getState().failure).toBeNull();
    await expect(coordinator.mutation({
      scope: "retry",
      prefix: "retry",
      operation: async () => "ok",
    })).resolves.toBe("ok");
  });

  it("does not publish errors when commit authority or publication is disabled", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    const failure = new LocalApiError(409, {
      code: "revision_conflict",
      message: "Conflict.",
    });

    const existing = new LocalApiError(503, {
      code: "existing",
      message: "Existing failure.",
    });
    store.setState({ failure: existing });
    await expect(coordinator.mutation({
      scope: "stale",
      prefix: "stale",
      canCommit: () => false,
      operation: async () => {
        throw failure;
      },
    })).rejects.toMatchObject({ cause: failure });
    expect(store.getState().failure).toBe(existing);

    await expect(coordinator.mutation({
      scope: "quiet",
      prefix: "quiet",
      publishError: false,
      operation: async () => {
        throw failure;
      },
    })).rejects.toBe(failure);
    expect(store.getState().failure).toBe(existing);
  });

  it("supports suppressing only an expected recovery error", async () => {
    const store = createWorkbenchStore();
    const coordinator = new MutationCoordinator(store, () => "request-1");
    const expected = new LocalApiError(409, {
      code: "turn_no_active",
      message: "The Turn already completed.",
    });

    await expect(coordinator.mutation({
      scope: "steer",
      prefix: "steer",
      publishError: (error) => error !== expected,
      operation: async () => { throw expected; },
    })).rejects.toBe(expected);

    expect(store.getState().failure).toBeNull();
  });

  it("forgets one scope without disturbing retained IDs for other scopes", async () => {
    const requestId = vi.fn((prefix: string) =>
      `${prefix}-${requestId.mock.calls.length}`);
    const coordinator = new MutationCoordinator(
      createWorkbenchStore(),
      requestId,
    );
    const seen: string[] = [];
    const fail = (scope: string) => coordinator.mutation({
      scope,
      prefix: scope,
      operation: async (id) => {
        seen.push(id);
        throw new Error("uncertain");
      },
    });

    await expect(fail("a")).rejects.toThrow();
    await expect(fail("b")).rejects.toThrow();
    coordinator.forgetScope("a");
    await expect(fail("a")).rejects.toThrow();
    await expect(fail("b")).rejects.toThrow();

    expect(seen).toEqual(["a-1", "b-2", "a-3", "b-2"]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
