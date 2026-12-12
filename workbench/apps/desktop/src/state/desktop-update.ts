// Boundary: renderer projection of Electron-owned update state.

export type DesktopUpdateWorkCategory =
  | "visibleTurn"
  | "meetingCapture"
  | "meetingJob"
  | "automationRun"
  | "transferWork"
  | "hostFileWriter"
  | "hostToolOperation"
  | "unknown";

export interface DesktopUpdateReadiness {
  schemaVersion: 1;
  complete: boolean;
  categories: Array<{ category: DesktopUpdateWorkCategory; count: number }>;
}

export interface DesktopUpdatePreferences {
  automaticChecks: boolean;
  backgroundDownloads: boolean;
}

interface DesktopUpdateVersionState {
  version: string;
  releaseNotes?: string;
}

export type DesktopUpdateState =
  | { state: "idle" }
  | { state: "checking" }
  | ({ state: "available" } & DesktopUpdateVersionState)
  | ({ state: "downloading"; progressPercent: number } & DesktopUpdateVersionState)
  | ({ state: "ready" } & DesktopUpdateVersionState)
  | ({ state: "confirming"; readiness: DesktopUpdateReadiness } & DesktopUpdateVersionState)
  | ({ state: "installing" } & DesktopUpdateVersionState)
  | ({ state: "recovering" } & DesktopUpdateVersionState)
  | ({ state: "handoffUnknown" } & DesktopUpdateVersionState)
  | { state: "failed"; retryable: true; recoveryRequired?: true };
