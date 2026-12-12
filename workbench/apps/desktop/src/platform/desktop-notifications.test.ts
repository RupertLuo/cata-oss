import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PendingInteraction, ThreadResource, TurnState } from "../local-backend/contracts";
import type { WorkbenchState } from "../state/workbench-store";
import { writeNotificationPreferences } from "../features/settings/notification-preferences";
import { watchDesktopAlerts } from "./desktop-notifications";

const playCompletion = vi.fn();
const playApproval = vi.fn();
vi.mock("../features/common/alert-sounds", () => ({
  playApprovalSound: () => playApproval(),
  playCompletionSound: () => playCompletion(),
}));

type Listener = (state: WorkbenchState, previous: WorkbenchState) => void;

function workbenchState(turnState: TurnState, interactionIds: string[] = []): WorkbenchState {
  const thread = {
    id: "thread-1",
    turns: [{ id: "turn-1", state: turnState, items: [] }],
  } as unknown as ThreadResource;
  return {
    interactions: Object.fromEntries(
      interactionIds.map((id) => [id, { id } as unknown as PendingInteraction]),
    ),
    threads: { "thread-1": thread },
  } as unknown as WorkbenchState;
}

let listener: Listener | null = null;
const store = {
  subscribe: (next: Listener) => {
    listener = next;
    return () => { listener = null; };
  },
};

const turnComplete = vi.fn(async () => ({ shown: true }));
const approval = vi.fn(async () => ({ shown: true }));

/** Drive one store update from "running" to `turnState`, as a real turn settling would. */
function settle(turnState: TurnState = "completed") {
  listener?.(workbenchState(turnState), workbenchState("inProgress"));
}

/** Drive one store update where a new approval interaction arrives mid-run. */
function requestApproval() {
  listener?.(workbenchState("inProgress", ["ask-1"]), workbenchState("inProgress"));
}

beforeEach(() => {
  window.localStorage.clear();
  // restoreMocks only restores spies; these module-level fns would otherwise accumulate counts.
  for (const mock of [playCompletion, playApproval, turnComplete, approval]) mock.mockClear();
  vi.stubGlobal("catalystDesktop", { notifications: { approval, turnComplete } });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  listener = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("watchDesktopAlerts", () => {
  it("sounds a foreground completion but raises no system notification for it", () => {
    watchDesktopAlerts(store);
    settle();

    expect(playCompletion).toHaveBeenCalledTimes(1);
    // A focused window is already showing the result; only the audible cue is welcome.
    expect(turnComplete).not.toHaveBeenCalled();
  });

  it("sounds a foreground approval request, which blocks the run until answered", () => {
    watchDesktopAlerts(store);
    requestApproval();

    expect(playApproval).toHaveBeenCalledTimes(1);
    expect(playCompletion).not.toHaveBeenCalled();
    expect(approval).not.toHaveBeenCalled();
  });

  it("raises both channels once the window is away", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    watchDesktopAlerts(store);
    settle();

    expect(playCompletion).toHaveBeenCalledTimes(1);
    expect(turnComplete).toHaveBeenCalledWith({ failed: false });
  });

  it("plays only the approval cue when one update carries both events", () => {
    watchDesktopAlerts(store);
    listener?.(workbenchState("completed", ["ask-1"]), workbenchState("inProgress"));

    expect(playApproval).toHaveBeenCalledTimes(1);
    expect(playCompletion).not.toHaveBeenCalled();
  });

  it("honours a narrowed sound trigger and a disabled system alert", () => {
    writeNotificationPreferences({
      approvalSound: "off",
      completionSound: "unfocused",
      systemAlerts: false,
    });
    watchDesktopAlerts(store);
    settle();
    requestApproval();
    expect(playCompletion).not.toHaveBeenCalled();
    expect(playApproval).not.toHaveBeenCalled();

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    settle();
    expect(playCompletion).toHaveBeenCalledTimes(1);
    expect(turnComplete).not.toHaveBeenCalled();
  });

  it("stays silent for turns that were never observed running", () => {
    watchDesktopAlerts(store);
    // History load / thread hydration: the turn arrives already terminal.
    listener?.(workbenchState("completed"), workbenchState("completed"));
    expect(playCompletion).not.toHaveBeenCalled();
  });

  it("still sounds outside Electron, where there is no alert bridge", () => {
    vi.stubGlobal("catalystDesktop", undefined);
    watchDesktopAlerts(store);
    settle();
    expect(playCompletion).toHaveBeenCalledTimes(1);
  });
});
