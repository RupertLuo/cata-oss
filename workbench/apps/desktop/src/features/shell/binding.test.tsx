import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ShellCommandPort } from "../../state/commands/ports";
import { createWorkbenchStore } from "../../state/workbench-store";
import { openArtifactPath } from "../../platform/artifact-open";
import {
  checkDesktopUpdate,
  desktopUpdateStatus,
  requestDesktopUpdateInstall,
  watchDesktopUpdate,
} from "../../platform/desktop-updater";
import { openProjectFile } from "../../platform/project-files";
import { inspectProjectRoot } from "../../platform/project-root";
import { useShellBinding } from "./binding";

vi.mock("../../platform/artifact-open", () => ({
  openArtifactPath: vi.fn(async (path: string) => ({ status: "opened" as const, path })),
}));
vi.mock("../../platform/desktop-updater", () => ({
  checkDesktopUpdate: vi.fn(async () => undefined),
  cancelDesktopUpdateInstall: vi.fn(async () => undefined),
  desktopUpdatePreferences: vi.fn(async () => ({ automaticChecks: true, backgroundDownloads: true })),
  desktopUpdateStatus: vi.fn(async () => ({ state: "idle" as const })),
  downloadDesktopUpdate: vi.fn(async () => undefined),
  requestDesktopUpdateInstall: vi.fn(async () => undefined),
  retryDesktopUpdateRecovery: vi.fn(async () => undefined),
  setDesktopUpdatePreferences: vi.fn(async (value) => value),
  watchDesktopUpdate: vi.fn(() => () => undefined),
}));
vi.mock("../../platform/project-files", () => ({
  openProjectFile: vi.fn(async () => ({ status: "opened" as const })),
}));
vi.mock("../../platform/project-root", () => ({
  inspectProjectRoot: vi.fn(async (root: string) => ({ status: "available" as const, root })),
}));

describe("useShellBinding", () => {
  it("dismisses only the displayed failure and keeps a newer identical failure visible", () => {
    const store = createWorkbenchStore();
    const failure = {
      code: "runtime_request_failed", message: "Failed", action: "Retry",
      status: 502, retryable: true, diagnostic: null,
    };
    store.setState({ failure });
    const { result, unmount } = renderHook(() => useShellBinding(
      store, shellCommands({}), async () => undefined,
    ));
    act(() => result.current.actions.dismissFailure(failure));
    expect(store.getState().failure).toBeNull();
    const newerFailure = { ...failure };
    act(() => store.setState({ failure: newerFailure }));
    act(() => result.current.actions.dismissFailure(failure));
    expect(store.getState().failure).toBe(newerFailure);
    act(() => result.current.actions.dismissFailure(newerFailure));
    unmount();
    const reopened = renderHook(() => useShellBinding(
      store, shellCommands({}), async () => undefined,
    ));
    expect(reopened.result.current.state.failure).toBeNull();
    reopened.unmount();
  });

  it("keeps logout on the account boundary and routes live actions to the current runtime", async () => {
    const logout = vi.fn(async () => undefined);
    const refreshAccountUsage = vi.fn(async () => undefined);
    const readMeetingTranscription = vi.fn(async () => undefined);
    const onAccountEpochChange = vi.fn(async <T,>(operation: () => Promise<T>) => {
      await operation();
    });
    const store = createWorkbenchStore();
    const commands = shellCommands({
      logout,
      refreshAccountUsage,
      readMeetingTranscription,
    });
    const { result } = renderHook(() => useShellBinding(
      store,
      commands,
      onAccountEpochChange,
    ));

    await act(async () => {
      await result.current.actions.checkDesktopUpdate();
      await result.current.actions.inspectProjectRoot("/workspace");
      await result.current.actions.openArtifactPath("/workspace/report.pdf");
      await result.current.actions.openProjectFile("/workspace", "report.pdf");
      await result.current.actions.requestDesktopUpdateInstall();
      await result.current.actions.refreshAccountUsage();
      await result.current.actions.refreshMeetingTranscription();
      result.current.actions.logout();
    });

    expect(checkDesktopUpdate).toHaveBeenCalledOnce();
    expect(inspectProjectRoot).toHaveBeenCalledWith("/workspace");
    expect(requestDesktopUpdateInstall).toHaveBeenCalledOnce();
    expect(openArtifactPath).toHaveBeenCalledWith("/workspace/report.pdf");
    expect(openProjectFile).toHaveBeenCalledWith("/workspace", "report.pdf");
    expect(readMeetingTranscription).toHaveBeenCalledOnce();
    expect(refreshAccountUsage).toHaveBeenCalledOnce();
    expect(onAccountEpochChange).toHaveBeenCalledOnce();
    expect(logout).toHaveBeenCalledOnce();
    expect(result.current.state).toEqual({
      account: store.getState().account,
      accountUsage: store.getState().accountUsage,
      desktopUpdate: store.getState().desktopUpdate,
      failure: store.getState().failure,
      legacyHistoryNotice: store.getState().legacyHistoryNotice,
      meetingTranscription: store.getState().meetingTranscription,
      rootState: store.getState().rootState,
    });
  });

  it("projects initial and streamed Electron updater state into the shell store", async () => {
    vi.mocked(desktopUpdateStatus).mockResolvedValueOnce({
      state: "available",
      version: "0.1.45",
    });
    let publish: ((state: {
      state: "downloading";
      version: string;
      progressPercent: number;
    }) => void) | undefined;
    vi.mocked(watchDesktopUpdate).mockImplementationOnce((callback) => {
      publish = callback;
      return () => undefined;
    });
    const store = createWorkbenchStore();

    renderHook(() => useShellBinding(
      store,
      shellCommands({}),
      async () => undefined,
    ));

    await act(async () => undefined);
    expect(store.getState().desktopUpdate).toEqual({
      state: "available",
      version: "0.1.45",
    });

    act(() => publish?.({
      state: "downloading",
      version: "0.1.45",
      progressPercent: 37,
    }));
    expect(store.getState().desktopUpdate).toEqual({
      progressPercent: 37,
      state: "downloading",
      version: "0.1.45",
    });
  });
});

function shellCommands(
  commands: Record<string, unknown>,
): ShellCommandPort {
  return {
    abortMeetingTranscription: vi.fn(async () => undefined),
    dismissLegacyHistoryNotice: vi.fn(),
    logout: vi.fn(async () => undefined),
    refreshAccountUsage: vi.fn(async () => undefined),
    readMeetingTranscription: vi.fn(async () => undefined),
    ...commands,
  } as unknown as ShellCommandPort;
}
