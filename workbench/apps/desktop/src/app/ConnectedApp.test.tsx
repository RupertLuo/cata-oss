import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createWorkbenchStore } from "../state/workbench-store";
import type { WorkbenchSession } from "./session/connect-local-backend";
import { ConnectedApp } from "./ConnectedApp";

const bindings = vi.hoisted(() => {
  const conversation = {
    state: {
      activeThreadId: null,
      capabilities: [],
      compactingThreadIds: {},
      contextUsageByThread: {},
      draft: true,
      errorCode: null,
      historyRerunBySource: {},
      interactions: {},
      models: [],
      selectedModelId: null,
      settings: null,
      threads: {},
    },
    actions: {
      downloadArtifact: vi.fn(),
      interrupt: vi.fn(),
      listArtifacts: vi.fn(),
      prewarm: vi.fn(),
      respond: vi.fn(),
      selectThread: vi.fn(),
      selectThreadModel: vi.fn(),
    },
  };
  return {
    account: {
      state: {
        rootState: "ready",
        account: { access: "authenticated", user: null },
      },
      actions: {},
    },
    automations: { state: {}, actions: {} },
    conversation,
    integrations: { state: {}, actions: {} },
    meeting: { state: {}, actions: {} },
    pptPro: { state: {}, actions: {} },
    researchRepository: { brokerReports: { state: {}, actions: {} } },
    selectedChannel: {},
    settings: { state: {}, actions: {} },
    shell: { state: {}, actions: {} },
    transferStation: {
      state: { items: [], loadStatus: "ready", errorCode: null },
      actions: {},
    },
    workspace: { state: {}, actions: {} },
  };
});
const shellProps = vi.hoisted(() => vi.fn());
const accountGateProps = vi.hoisted(() => vi.fn());

vi.mock("../features/account/AccountGate", () => ({
  AccountGate: (props: unknown) => {
    accountGateProps(props);
    return <div>bound-account-gate</div>;
  },
}));

vi.mock("../features/account/binding", () => ({
  useAccountBinding: () => bindings.account,
}));
vi.mock("../features/automations/binding", () => ({
  useAutomationsBinding: () => bindings.automations,
}));
vi.mock("../features/conversation/binding", () => ({
  useConversationBinding: () => bindings.conversation,
}));
vi.mock("../features/integrations/binding", () => ({
  useIntegrationsBinding: () => bindings.integrations,
}));
vi.mock("../features/meeting/binding", () => ({
  useMeetingBinding: () => bindings.meeting,
}));
vi.mock("../features/ppt-pro/binding", () => ({
  usePptProBinding: () => bindings.pptPro,
}));
vi.mock("../features/research-repository/binding", () => ({
  useResearchRepositoryBinding: () => bindings.researchRepository,
}));
vi.mock("../features/selected-channel/binding", () => ({
  useSelectedChannelBinding: () => bindings.selectedChannel,
}));
vi.mock("../features/settings/binding", () => ({
  useSettingsBinding: () => bindings.settings,
}));
vi.mock("../features/shell/binding", () => ({
  useShellBinding: () => bindings.shell,
}));
vi.mock("../features/transfer-station", () => ({
  useTransferStationBinding: () => bindings.transferStation,
}));
vi.mock("../features/workspace/binding", () => ({
  useWorkspaceBinding: () => bindings.workspace,
}));
vi.mock("../features/shell/WorkbenchShell", () => ({
  WorkbenchShell: (props: unknown) => {
    shellProps(props);
    return <div>bound-shell</div>;
  },
}));

afterEach(() => {
  cleanup();
  shellProps.mockClear();
  accountGateProps.mockClear();
});

describe("ConnectedApp", () => {
  it("wires only the Better Auth v2 signed-out actions", () => {
    const actions = {
      loginV2: vi.fn(),
      logout: vi.fn(),
      passwordResetComplete: vi.fn(),
      passwordResetStart: vi.fn(),
      registerStart: vi.fn(),
      registerVerify: vi.fn(),
    };
    bindings.account.state.rootState = "signedOut";
    bindings.account.state.account = { access: "signedOut", user: null };
    bindings.account.actions = actions;
    const store = createWorkbenchStore();
    const session = {
      commands: {
        meeting: {},
        researchRepository: {},
        selectedChannel: {},
      },
      disconnect: vi.fn(),
      store,
    } as unknown as WorkbenchSession;

    render(<ConnectedApp onAccountEpochChange={vi.fn()} session={session} />);

    expect(accountGateProps).toHaveBeenCalledWith({
      access: "signedOut",
      onLoginV2: actions.loginV2,
      onLogout: actions.logout,
      onPasswordResetComplete: actions.passwordResetComplete,
      onPasswordResetStart: actions.passwordResetStart,
      onRegisterStart: actions.registerStart,
      onRegisterVerify: actions.registerVerify,
    });
    bindings.account.state.rootState = "ready";
    bindings.account.state.account = { access: "authenticated", user: null };
    bindings.account.actions = {};
  });

  it("assembles the ready shell from concrete feature bindings", async () => {
    const store = createWorkbenchStore();
    store.setState({ rootState: "ready" });
    const session = {
      commands: {
        meeting: {},
        researchRepository: {},
        selectedChannel: {},
      },
      disconnect: vi.fn(),
      store,
    } as unknown as WorkbenchSession;

    render(
      <ConnectedApp
        onAccountEpochChange={vi.fn()}
        session={session}
      />,
    );

    await waitFor(() => expect(shellProps).toHaveBeenCalled());
    expect(shellProps).toHaveBeenLastCalledWith(expect.objectContaining({
      automations: bindings.automations,
      conversation: bindings.conversation,
      integrations: bindings.integrations,
      pptPro: bindings.pptPro,
      settings: bindings.settings,
      shell: bindings.shell,
      transferStation: bindings.transferStation,
      workspace: bindings.workspace,
    }));
  });

  it("does not rerender the composition root for an unrelated Store update", async () => {
    const store = createWorkbenchStore();
    store.setState({ rootState: "ready" });
    const session = {
      commands: {
        meeting: {},
        researchRepository: {},
        selectedChannel: {},
      },
      disconnect: vi.fn(),
      store,
    } as unknown as WorkbenchSession;

    render(
      <ConnectedApp
        onAccountEpochChange={vi.fn()}
        session={session}
      />,
    );
    await waitFor(() => expect(shellProps).toHaveBeenCalledTimes(1));

    act(() => store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));

    expect(shellProps).toHaveBeenCalledTimes(1);
  });
});
