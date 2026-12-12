import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type {
  AccountLoginV2Request,
  AccountPasswordResetCompleteRequest,
  AccountPasswordResetStartRequest,
  AccountRegisterStartRequest,
  AccountRegisterVerifyRequest,
} from "../../local-backend/contracts";
import type { AccountCommandPort } from "../../state/commands/ports";
import type { WorkbenchState, WorkbenchStore } from "../../state/workbench-store";

export interface AccountBinding {
  state: Pick<WorkbenchState, "account" | "rootState">;
  actions: {
    logout(): Promise<void>;
    loginV2(request: AccountLoginV2Request): Promise<void>;
    passwordResetComplete(request: AccountPasswordResetCompleteRequest): Promise<void>;
    passwordResetStart(request: AccountPasswordResetStartRequest): Promise<void>;
    registerStart(request: AccountRegisterStartRequest): Promise<void>;
    registerVerify(request: AccountRegisterVerifyRequest): Promise<void>;
  };
}

export function useAccountBinding(
  store: WorkbenchStore,
  commands: AccountCommandPort,
  onAccountEpochChange: <T>(operation: () => Promise<T>) => Promise<void>,
): AccountBinding {
  const bindingState = useStore(
    store,
    useShallow((state) => ({
      account: state.account,
      rootState: state.rootState,
    })),
  );
  const actions = useMemo<AccountBinding["actions"]>(
    () => ({
      logout: () => onAccountEpochChange(() => commands.logout()),
      loginV2: (request) =>
        onAccountEpochChange(() => commands.loginV2(request)),
      passwordResetComplete: (request) =>
        commands.passwordResetComplete(request),
      passwordResetStart: (request) =>
        commands.passwordResetStart(request),
      registerStart: (request) =>
        commands.registerStart(request),
      registerVerify: (request) =>
        commands.registerVerify(request),
    }),
    [commands, onAccountEpochChange],
  );
  return useMemo(
    () => ({ state: bindingState, actions }),
    [actions, bindingState],
  );
}
