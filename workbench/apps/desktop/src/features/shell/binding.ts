import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { openArtifactPath } from "../../platform/artifact-open";
import { watchDesktopAlerts } from "../../platform/desktop-notifications";
import {
  cancelDesktopUpdateInstall,
  checkDesktopUpdate,
  desktopUpdatePreferences,
  desktopUpdateStatus,
  downloadDesktopUpdate,
  requestDesktopUpdateInstall,
  retryDesktopUpdateRecovery,
  setDesktopUpdatePreferences,
  watchDesktopUpdate,
  type DesktopUpdatePreferences,
  type DesktopUpdateState,
} from "../../platform/desktop-updater";
import { openProjectFile } from "../../platform/project-files";
import {
  inspectProjectRoot,
  type ProjectRootInspection,
} from "../../platform/project-root";
import type { ShellCommandPort } from "../../state/commands/ports";
import type { WorkbenchState, WorkbenchStore } from "../../state/workbench-store";
import { recordFailureHandler } from "../../platform/error-diagnostics";

export interface ShellBinding {
  state: Pick<
    WorkbenchState,
    | "account"
    | "accountUsage"
    | "desktopUpdate"
    | "failure"
    | "legacyHistoryNotice"
    | "meetingTranscription"
    | "rootState"
  >;
  actions: {
    dismissFailure(failure: NonNullable<WorkbenchState["failure"]>): void;
    checkDesktopUpdate(): Promise<unknown>;
    downloadDesktopUpdate(): Promise<unknown>;
    requestDesktopUpdateInstall(): Promise<unknown>;
    cancelDesktopUpdateInstall(): Promise<unknown>;
    dismissLegacyHistoryNotice(): void;
    retryDesktopUpdateRecovery(): Promise<unknown>;
    readDesktopUpdatePreferences(): Promise<DesktopUpdatePreferences>;
    saveDesktopUpdatePreferences(preferences: DesktopUpdatePreferences): Promise<DesktopUpdatePreferences>;
    abortMeetingTranscription(): Promise<unknown>;
    inspectProjectRoot(root: string): Promise<ProjectRootInspection>;
    logout(): void;
    openArtifactPath(path: string): Promise<unknown> | unknown;
    openProjectFile(
      root: string,
      relativePath: string,
    ): Promise<unknown> | unknown;
    refreshAccountUsage(): Promise<unknown>;
    refreshMeetingTranscription(): Promise<unknown>;
  };
}

export function useShellBinding(
  store: WorkbenchStore,
  commands: ShellCommandPort,
  onAccountEpochChange: <T>(operation: () => Promise<T>) => Promise<void>,
): ShellBinding {
  const bindingState = useStore(store, useShallow((state) => ({
    account: state.account,
    accountUsage: state.accountUsage,
    desktopUpdate: state.desktopUpdate,
    failure: state.failure,
    legacyHistoryNotice: state.legacyHistoryNotice,
    meetingTranscription: state.meetingTranscription,
    rootState: state.rootState,
  })));
  useEffect(() => watchDesktopAlerts(store), [store]);
  useEffect(() => {
    let active = true;
    let streamed = false;
    const project = (state: DesktopUpdateState) => {
      store.setState({ desktopUpdate: state });
    };
    const stopWatching = watchDesktopUpdate((state) => {
      if (!active) return;
      streamed = true;
      project(state);
    });
    void desktopUpdateStatus()
      .then((state) => {
        if (active && !streamed) project(state);
      })
      .catch(recordFailureHandler("desktop.update.status"));
    return () => {
      active = false;
      stopWatching();
    };
  }, [store]);
  useEffect(() => {
    if (![
      "starting",
      "recording",
      "paused",
      "stopping",
      "transcribing",
    ].includes(bindingState.meetingTranscription.state)) {
      return;
    }
    let requestPending = false;
    const interval = window.setInterval(() => {
      if (requestPending) return;
      requestPending = true;
      void commands.readMeetingTranscription()
        .catch(recordFailureHandler("meeting.transcription.read"))
        .finally(() => {
          requestPending = false;
        });
    }, 500);
    return () => window.clearInterval(interval);
  }, [
    bindingState.meetingTranscription.sessionId,
    bindingState.meetingTranscription.state,
    commands,
  ]);
  const actions = useMemo<ShellBinding["actions"]>(
    () => ({
      abortMeetingTranscription: () =>
        commands.abortMeetingTranscription(),
      cancelDesktopUpdateInstall,
      checkDesktopUpdate,
      downloadDesktopUpdate,
      dismissFailure: (failure) => {
        // Compare the original store object, not localized text: identical later failures are
        // distinct events and must survive an old notice's dismissal.
        store.setState((state) => state.failure === failure ? { failure: null } : state);
      },
      dismissLegacyHistoryNotice: () => commands.dismissLegacyHistoryNotice(),
      inspectProjectRoot,
      logout: () => {
        void onAccountEpochChange(() => commands.logout())
          .catch(recordFailureHandler("account.logout"));
      },
      openArtifactPath,
      openProjectFile,
      readDesktopUpdatePreferences: desktopUpdatePreferences,
      requestDesktopUpdateInstall,
      retryDesktopUpdateRecovery,
      saveDesktopUpdatePreferences: setDesktopUpdatePreferences,
      refreshAccountUsage: () => commands.refreshAccountUsage(),
      refreshMeetingTranscription: () => commands.readMeetingTranscription(),
    }),
    [commands, onAccountEpochChange, store],
  );
  return useMemo(
    () => ({ state: bindingState, actions }),
    [actions, bindingState],
  );
}
