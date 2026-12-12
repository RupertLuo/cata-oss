import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AccountLoginV2Request } from "../../local-backend/contracts";
import type { AccountCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useAccountBinding } from "./binding";

describe("useAccountBinding", () => {
  it("wraps login and logout in the account epoch boundary", async () => {
    const loginV2 = vi.fn(async () => accountResult);
    const registerStart = vi.fn(async () => undefined);
    const registerVerify = vi.fn(async () => undefined);
    const passwordResetStart = vi.fn(async () => undefined);
    const passwordResetComplete = vi.fn(async () => undefined);
    const onAccountEpochChange = vi.fn(async <T,>(operation: () => Promise<T>) => {
      await operation();
    });
    const store = createWorkbenchStore();
    const commands: AccountCommandPort = {
      logout: vi.fn(async () => accountResult),
      loginV2,
      registerStart,
      registerVerify,
      passwordResetStart,
      passwordResetComplete,
    };
    const { result } = renderHook(() => useAccountBinding(
      store,
      commands,
      onAccountEpochChange,
    ));
    const loginRequest: AccountLoginV2Request = {
      email: "login@example.com",
      password: "secret",
    };

    await act(async () => {
      await result.current.actions.loginV2(loginRequest);
      await result.current.actions.logout();
      await result.current.actions.registerStart({
        name: "Register",
        email: "register@example.com",
        password: "secret",
      });
      await result.current.actions.registerVerify({
        email: "register@example.com",
        otp: "123456",
      });
      await result.current.actions.passwordResetStart({ email: "reset@example.com" });
      await result.current.actions.passwordResetComplete({
        email: "reset@example.com",
        otp: "654321",
        password: "replacement",
      });
    });

    expect(onAccountEpochChange).toHaveBeenCalledTimes(2);
    expect(commands.logout).toHaveBeenCalledOnce();
    expect(loginV2).toHaveBeenCalledWith(loginRequest);
    expect(registerStart).toHaveBeenCalledOnce();
    expect(registerVerify).toHaveBeenCalledOnce();
    expect(passwordResetStart).toHaveBeenCalledOnce();
    expect(passwordResetComplete).toHaveBeenCalledOnce();
    expect(result.current.state).toEqual({
      account: store.getState().account,
      rootState: store.getState().rootState,
    });
  });

  it("rerenders only when its owned account slice changes", () => {
    const store = createWorkbenchStore();
    const commands = {
      logout: vi.fn(async () => accountResult),
      loginV2: vi.fn(async () => accountResult),
      registerStart: vi.fn(async () => undefined),
      registerVerify: vi.fn(async () => undefined),
      passwordResetStart: vi.fn(async () => undefined),
      passwordResetComplete: vi.fn(async () => undefined),
    } satisfies AccountCommandPort;
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useAccountBinding(store, commands, async (operation) => {
        await operation();
      });
    });

    act(() => store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));
    expect(renderCount).toBe(1);

    act(() => store.setState({ rootState: "ready" }));
    expect(renderCount).toBe(2);
    expect(result.current.state.rootState).toBe("ready");
  });
});

const accountResult = {
  authenticated: true,
  access: "active" as const,
  capabilities: [],
  user: {
    id: "user-1",
    email: "user@example.com",
    name: "User",
    role: "member" as const,
  },
};
