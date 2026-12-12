import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode, type PropsWithChildren } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  DesktopLocalBackendBootstrap,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../../state/workbench-store";
import type { WorkbenchSession } from "./connect-local-backend";
import { useWorkbenchSession } from "./use-workbench-session";

const oldBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-old",
  transport: "stdio",
};
const newBootstrap: DesktopLocalBackendBootstrap = {
  apiVersion: "v1",
  address: "stdio.invalid:0",
  serviceInstanceId: "service-new",
  transport: "stdio",
};
const recoveredAccount: AccountSnapshot = {
  authenticated: true,
  access: "active",
  accountId: "account-a",
  accountEpoch: 2,
  authoritySource: "live",
  capabilities: [],
  legacyHistoryRecovered: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useWorkbenchSession", () => {
  it("keeps the mounted session during a coalesced manual recovery and preserves valid selections", async () => {
    const first = fakeSession(recoveredAccount);
    const replacement = fakeSession(recoveredAccount);
    first.store.setState({ rootState: "degraded", activeProjectId: "project-1", draftPlacement: { type: "projectRoot", projectId: "project-1" } });
    replacement.store.setState({ rootState: "ready", projects: { "project-1": { id: "project-1" } } as never });
    const pending = deferred<DesktopLocalBackendBootstrap>();
    const recoverLocalBackend = vi.fn(() => pending.promise);
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const { result } = renderHook(() => useWorkbenchSession({ connect, recoverLocalBackend, replaceLocalBackend, startLocalBackend }));
    await waitFor(() => expect(result.current.session).toBe(first));
    let operation!: Promise<void>;
    act(() => {
      operation = result.current.recover();
      expect(result.current.recover()).toBe(operation);
    });
    expect(result.current.session).toBe(first);
    expect(result.current.recovery.phase).toBe("recovering");
    expect(first.disconnect).toHaveBeenCalledOnce();
    await act(async () => { pending.resolve(newBootstrap); await operation; });
    expect(result.current.session).toBe(replacement);
    expect(result.current.recovery.phase).toBe("recovered");
    expect(replacement.store.getState().activeProjectId).toBe("project-1");
    expect(replacement.store.getState().draftPlacement).toEqual({ type: "projectRoot", projectId: "project-1" });
    expect(recoverLocalBackend).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenLastCalledWith(newBootstrap, expect.any(Function));
  });

  it("retains the old session on recovery failure and retries only after another click", async () => {
    const first = fakeSession(recoveredAccount);
    const replacement = fakeSession({ ...recoveredAccount, accountId: "account-b" });
    first.store.setState({ rootState: "degraded", activeProjectId: "old-project" });
    replacement.store.setState({ rootState: "ready" });
    const recoverLocalBackend = vi.fn().mockRejectedValueOnce(new Error("restart failed")).mockResolvedValueOnce(newBootstrap);
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const { result } = renderHook(() => useWorkbenchSession({ connect, recoverLocalBackend, replaceLocalBackend, startLocalBackend }));
    await waitFor(() => expect(result.current.session).toBe(first));
    await act(async () => result.current.recover());
    expect(result.current.session).toBe(first);
    expect(result.current.recovery.phase).toBe("failed");
    expect(result.current.fatal).toBe(false);
    expect(recoverLocalBackend).toHaveBeenCalledTimes(1);
    await act(async () => result.current.recover());
    expect(result.current.session).toBe(replacement);
    expect(replacement.store.getState().activeProjectId).toBeNull();
    expect(result.current.recovery.revision).toBe(2);
    expect(first.disconnect).toHaveBeenCalledOnce();
  });

  it("retires a manual recovery connection that finishes after unmount", async () => {
    const first = fakeSession(recoveredAccount);
    const replacement = fakeSession(recoveredAccount);
    const pending = deferred<WorkbenchSession>();
    const connect = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const view = renderHook(() => useWorkbenchSession({ connect, replaceLocalBackend, startLocalBackend }));
    await waitFor(() => expect(view.result.current.session).toBe(first));
    let operation!: Promise<void>;
    await act(async () => { operation = view.result.current.recover(); await Promise.resolve(); });
    view.unmount();
    await act(async () => { pending.resolve(replacement); await operation; });
    expect(replacement.disconnect).toHaveBeenCalledOnce();
    expect(first.disconnect).toHaveBeenCalledOnce();
  });

  it("does not connect a StrictMode effect generation discarded before Backend start", async () => {
    const started = deferred<DesktopLocalBackendBootstrap>();
    const connect = vi.fn(async (
      _bootstrap: DesktopLocalBackendBootstrap,
      _isCurrent?: () => boolean,
    ) => fakeSession());
    const replaceLocalBackend = vi.fn();
    const startLocalBackend = vi.fn(() => started.promise);
    const StrictWrapper = ({ children }: PropsWithChildren) => (
      <StrictMode>{children}</StrictMode>
    );
    renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend,
      startLocalBackend,
    }), { wrapper: StrictWrapper });

    await act(async () => started.resolve(oldBootstrap));
    await waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const isCurrent = connect.mock.calls[0]?.[1];
    expect(isCurrent?.()).toBe(true);
  });

  it("disconnects an obsolete session that resolves after unmount", async () => {
    const pending = deferred<WorkbenchSession>();
    const session = fakeSession();
    const view = renderHook(() => useWorkbenchSession({
      connect: () => pending.promise,
      replaceLocalBackend: vi.fn(),
      startLocalBackend: async () => oldBootstrap,
    }));
    await act(async () => Promise.resolve());

    view.unmount();
    await act(async () => pending.resolve(session));

    expect(session.disconnect).toHaveBeenCalledOnce();
  });

  it("serializes account epoch replacement and disconnects each session once", async () => {
    const accountMutation = deferred<void>();
    const first = fakeSession();
    const replacement = fakeSession();
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? first : replacement
    ));
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const firstOperation = vi.fn(() => accountMutation.promise);
    const ignoredOperation = vi.fn(async () => undefined);
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend,
      startLocalBackend,
    }));
    await waitFor(() => expect(result.current.session).toBe(first));
    expect(result.current.startupReason).toBe("initial");

    let firstBoundary!: Promise<void>;
    let duplicateBoundary!: Promise<void>;
    act(() => {
      firstBoundary = result.current.replaceAfterAccount(firstOperation);
      duplicateBoundary = result.current.replaceAfterAccount(ignoredOperation);
    });
    expect(duplicateBoundary).toBe(firstBoundary);
    await act(async () => accountMutation.resolve());
    await act(async () => firstBoundary);

    expect(firstOperation).toHaveBeenCalledOnce();
    expect(ignoredOperation).not.toHaveBeenCalled();
    expect(first.disconnect).toHaveBeenCalledOnce();
    expect(replacement.disconnect).not.toHaveBeenCalled();
    expect(result.current.session).toBe(replacement);
    expect(result.current.startupReason).toBe("accountReplacement");
  });

  it("replaces a degraded Backend after login publishes live authority", async () => {
    const degraded = fakeSession();
    const active = fakeSession(recoveredAccount);
    let replacementStarted = false;
    const connect = vi.fn(async () => replacementStarted ? active : degraded);
    const replaceLocalBackend = vi.fn(async () => {
      replacementStarted = true;
      return newBootstrap;
    });
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend,
      startLocalBackend: vi.fn(async () => oldBootstrap),
    }));
    await waitFor(() => expect(result.current.session).toBe(degraded));

    await act(async () => result.current.replaceAfterAccount(async () => {
      throw new LocalApiError(503, {
        code: "product_account_restart_required",
        message: "Product Account recovery requires a fresh Backend.",
      });
    }));

    expect(replaceLocalBackend).toHaveBeenCalledOnce();
    expect(degraded.disconnect).toHaveBeenCalledOnce();
    expect(result.current.session).toBe(active);
  });

  it.each([
    {
      caseLabel: "carries legacy recovery success into the replacement session store",
      operationResult: recoveredAccount,
      expectedNotice: true,
    },
    {
      caseLabel: "does not show a replacement notice for generic account results",
      operationResult: { fresh: true },
      expectedNotice: false,
    },
    {
      caseLabel: "does not trust a malformed replacement recovery result",
      operationResult: { legacyHistoryRecovered: true },
      expectedNotice: false,
    },
    {
      caseLabel: "does not carry recovery from a signed-out response",
      operationResult: {
        ...recoveredAccount,
        authenticated: false,
        access: "signedOut" as const,
      },
      expectedNotice: false,
    },
    {
      caseLabel: "does not carry recovery from last-known-good authority",
      operationResult: {
        ...recoveredAccount,
        authoritySource: "lastKnownGood" as const,
      },
      expectedNotice: false,
    },
    {
      caseLabel: "does not carry recovery without an account owner",
      operationResult: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 2,
        authoritySource: "live" as const,
        capabilities: [],
        legacyHistoryRecovered: true as const,
      },
      expectedNotice: false,
    },
  ])("$caseLabel", async ({ operationResult, expectedNotice }) => {
    const first = fakeSession();
    const replacement = fakeSession(recoveredAccount);
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? first : replacement
    ));
    const replaceLocalBackend = vi.fn(async () => newBootstrap);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend,
      startLocalBackend,
    }));
    await waitFor(() => expect(result.current.session).toBe(first));

    await act(async () => result.current.replaceAfterAccount(async () => operationResult));

    expect(result.current.session).toBe(replacement);
    expect(replacement.store.getState().legacyHistoryNotice).toBe(expectedNotice);
  });

  it("carries recovery through replacement failure into a retried startup", async () => {
    const first = fakeSession();
    const retried = fakeSession(recoveredAccount);
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? first : retried
    ));
    const startLocalBackend = vi.fn()
      .mockResolvedValueOnce(oldBootstrap)
      .mockResolvedValueOnce(newBootstrap);
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend: vi.fn(async () => {
        throw new Error("replacement failed");
      }),
      startLocalBackend,
    }));
    await waitFor(() => expect(result.current.session).toBe(first));

    await act(async () => {
      await expect(result.current.replaceAfterAccount(
        async () => recoveredAccount,
      )).rejects.toThrow("replacement failed");
    });
    expect(result.current.startupReason).toBe("accountReplacement");
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.session).toBe(retried));

    expect(retried.store.getState().legacyHistoryNotice).toBe(true);
  });

  it.each([
    {
      caseLabel: "another account",
      retriedAccount: { ...recoveredAccount, accountId: "account-b" },
    },
    {
      caseLabel: "signed out",
      retriedAccount: {
        authenticated: false,
        access: "signedOut" as const,
        accountEpoch: recoveredAccount.accountEpoch,
        authoritySource: "live" as const,
        capabilities: [],
      },
    },
    {
      caseLabel: "another epoch",
      retriedAccount: { ...recoveredAccount, accountEpoch: 3 },
    },
  ])("clears recovery when replacement retry hydrates $caseLabel", async ({ retriedAccount }) => {
    const first = fakeSession();
    const mismatched = fakeSession(retriedAccount);
    const laterMatch = fakeSession(recoveredAccount);
    const connect = vi.fn(async () => connect.mock.calls.length === 1
      ? first
      : connect.mock.calls.length === 2
        ? mismatched
        : laterMatch);
    const startLocalBackend = vi.fn(async () => oldBootstrap);
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend: vi.fn(async () => {
        throw new Error("replacement failed");
      }),
      startLocalBackend,
    }));
    await waitFor(() => expect(result.current.session).toBe(first));

    await expect(act(async () => result.current.replaceAfterAccount(
      async () => recoveredAccount,
    ))).rejects.toThrow("replacement failed");
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.session).toBe(mismatched));
    expect(mismatched.store.getState().legacyHistoryNotice).toBe(false);

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.session).toBe(laterMatch));
    expect(laterMatch.store.getState().legacyHistoryNotice).toBe(false);
  });

  it("releases the account boundary after a synchronous account operation throw", async () => {
    const first = fakeSession();
    const replacement = fakeSession();
    const connect = vi.fn(async () => (
      connect.mock.calls.length === 1 ? first : replacement
    ));
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend: vi.fn(async () => newBootstrap),
      startLocalBackend: vi.fn(async () => oldBootstrap),
    }));
    await waitFor(() => expect(result.current.session).not.toBeNull());

    const failedBoundary = result.current.replaceAfterAccount(() => {
      throw new Error("synchronous account failure");
    });
    await expect(failedBoundary).rejects.toThrow("synchronous account failure");

    const retry = vi.fn(async () => undefined);
    let retriedBoundary!: Promise<void>;
    act(() => {
      retriedBoundary = result.current.replaceAfterAccount(retry);
    });
    await act(async () => retriedBoundary);

    expect(retry).toHaveBeenCalledOnce();
    expect(retriedBoundary).not.toBe(failedBoundary);
  });

  it("publishes fatal only for the latest failed generation", async () => {
    const firstConnect = deferred<WorkbenchSession>();
    const latestConnect = deferred<WorkbenchSession>();
    const first = {
      connect: () => firstConnect.promise,
      replaceLocalBackend: vi.fn(),
      startLocalBackend: async () => oldBootstrap,
    };
    const latest = {
      connect: () => latestConnect.promise,
      replaceLocalBackend: vi.fn(),
      startLocalBackend: async () => newBootstrap,
    };
    const { result, rerender } = renderHook(
      ({ options }) => useWorkbenchSession(options),
      { initialProps: { options: first } },
    );
    await act(async () => Promise.resolve());
    rerender({ options: latest });
    await act(async () => Promise.resolve());

    await act(async () => firstConnect.reject(new Error("obsolete failure")));
    expect(result.current.fatal).toBe(false);

    await act(async () => latestConnect.reject(new Error("latest failure")));
    expect(result.current.fatal).toBe(true);
  });

  it("retries Local Backend startup from a fatal session", async () => {
    const recovered = fakeSession();
    const startLocalBackend = vi.fn()
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce(newBootstrap);
    const connect = vi.fn(async () => recovered);
    const { result } = renderHook(() => useWorkbenchSession({
      connect,
      replaceLocalBackend: vi.fn(),
      startLocalBackend,
    }));
    await waitFor(() => expect(result.current.fatal).toBe(true));

    act(() => result.current.retry());

    await waitFor(() => expect(result.current.session).toBe(recovered));
    expect(startLocalBackend).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledOnce();
    expect(result.current.fatal).toBe(false);
  });
});

function fakeSession(account?: AccountSnapshot): WorkbenchSession {
  const store = createWorkbenchStore();
  if (account) store.setState({ account });
  return {
    commands: {} as WorkbenchSession["commands"],
    disconnect: vi.fn(),
    store,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
