// Boundary: Renderer→desktop-host adapter for "task complete / needs approval" alerts.
// Watches the workbench store for the two moments worth announcing — a turn finishing, or an approval
// interaction arriving — and raises the alert kinds the user left enabled.
//
// The two kinds gate differently on purpose. A system notification exists to reach someone who looked
// away, so a focused window never gets one. The sound is the opposite: waiting on a run you are
// watching is exactly when an audible "it's done" earns its keep, so its trigger is the user's choice.

import type { TurnState } from "../local-backend/contracts";
import { playApprovalSound, playCompletionSound } from "../features/common/alert-sounds";
import {
  readNotificationPreferences,
  shouldPlaySound,
} from "../features/settings/notification-preferences";
import type { WorkbenchState, WorkbenchStore } from "../state/workbench-store";
import { recordBestEffortFailureHandler } from "./error-diagnostics";

type AlertBridge = {
  turnComplete(payload?: { failed?: boolean }): Promise<{ shown: boolean }>;
  approval(): Promise<{ shown: boolean }>;
};

function alertBridge(): AlertBridge | null {
  const desktop = (window as { catalystDesktop?: { notifications?: AlertBridge } }).catalystDesktop;
  return desktop?.notifications ?? null;
}

function isWindowInForeground(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

function turnStateById(state: WorkbenchState): Map<string, TurnState> {
  const states = new Map<string, TurnState>();
  for (const thread of Object.values(state.threads)) {
    for (const turn of thread.turns) states.set(turn.id, turn.state);
  }
  return states;
}

// A single store update can settle several turns at once (e.g. a thread reconcile). Report at most one
// alert per update, preferring the "completed" wording so a routine finish never reads as a failure.
function detectTurnCompletion(
  state: WorkbenchState,
  previous: WorkbenchState,
): "completed" | "failed" | null {
  const before = turnStateById(previous);
  let completed = false;
  let failed = false;
  for (const thread of Object.values(state.threads)) {
    for (const turn of thread.turns) {
      // Only a turn we already observed running counts as "just finished". Turns that appear already
      // terminal (history load, thread hydration) never had an in-progress predecessor here, so they
      // are silent — the alert marks the agent handing control back, not the arrival of old records.
      if (before.get(turn.id) !== "inProgress") continue;
      if (turn.state === "completed") completed = true;
      else if (turn.state === "failed") failed = true;
    }
  }
  return completed ? "completed" : failed ? "failed" : null;
}

function hasNewInteraction(state: WorkbenchState, previous: WorkbenchState): boolean {
  for (const id of Object.keys(state.interactions)) {
    if (!(id in previous.interactions)) return true;
  }
  return false;
}

export function watchDesktopAlerts(store: Pick<WorkbenchStore, "subscribe">): () => void {
  // The bridge may be absent (web mode), but the sound still works there, so the watcher runs either way.
  const bridge = alertBridge();
  return store.subscribe((state, previous) => {
    const completion = detectTurnCompletion(state, previous);
    const approval = hasNewInteraction(state, previous);
    const foreground = isWindowInForeground();
    // Read per event rather than per subscription: the setting can change while the app is running.
    const preferences = readNotificationPreferences();

    // Approval outranks completion when a single update carries both: the run is blocked on the user,
    // and stacking two cues in one tick would just smear into noise.
    if (approval && shouldPlaySound(preferences.approvalSound, foreground)) playApprovalSound();
    else if (completion && shouldPlaySound(preferences.completionSound, foreground)) {
      playCompletionSound();
    }

    // Never interrupt a user who is already looking at the window; nothing to track, so skipping is safe.
    if (!bridge || !preferences.systemAlerts || foreground) return;
    // error-policy: best-effort native completion alert cannot change the completed Turn state
    if (completion) void bridge.turnComplete({ failed: completion === "failed" })
      .catch(recordBestEffortFailureHandler("desktop-notification.turn-complete"));
    // error-policy: best-effort native approval alert cannot change the pending approval state
    if (approval) void bridge.approval()
      .catch(recordBestEffortFailureHandler("desktop-notification.approval"));
  });
}
