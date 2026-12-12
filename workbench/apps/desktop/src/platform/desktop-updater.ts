import type {
  DesktopUpdatePreferences,
  DesktopUpdateReadiness,
  DesktopUpdateState,
  DesktopUpdateWorkCategory,
} from "../state/desktop-update";

export type {
  DesktopUpdatePreferences,
  DesktopUpdateState,
} from "../state/desktop-update";

const VERSION = /^[0-9A-Za-z.+-]{1,64}$/u;
const WORK_CATEGORIES = new Set<DesktopUpdateWorkCategory>([
  "visibleTurn",
  "meetingCapture",
  "meetingJob",
  "automationRun",
  "transferWork",
  "hostFileWriter",
  "hostToolOperation",
  "unknown",
]);

export async function desktopUpdateStatus(): Promise<DesktopUpdateState> {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) return { state: "idle" };
  return decodeDesktopUpdateState(await bridge.status());
}

export async function checkDesktopUpdate(): Promise<void> {
  await window.catalystDesktop?.desktopUpdate?.check();
}

export async function downloadDesktopUpdate(): Promise<void> {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) throw new Error("Desktop updater is unavailable.");
  await bridge.download();
}

export async function requestDesktopUpdateInstall(): Promise<void> {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) throw new Error("Desktop updater is unavailable.");
  decodeDesktopUpdateState(await bridge.requestInstall());
}

export async function cancelDesktopUpdateInstall(): Promise<void> {
  await window.catalystDesktop?.desktopUpdate?.cancelInstall();
}

export async function retryDesktopUpdateRecovery(): Promise<void> {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) throw new Error("Desktop updater is unavailable.");
  await bridge.retryRecovery();
}

export async function desktopUpdatePreferences(): Promise<DesktopUpdatePreferences> {
  const value = await window.catalystDesktop?.desktopUpdate?.preferences();
  return decodeDesktopUpdatePreferences(value);
}

export async function setDesktopUpdatePreferences(
  preferences: DesktopUpdatePreferences,
): Promise<DesktopUpdatePreferences> {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) throw new Error("Desktop updater is unavailable.");
  return decodeDesktopUpdatePreferences(await bridge.setPreferences(preferences));
}

export function watchDesktopUpdate(
  callback: (state: DesktopUpdateState) => void,
): () => void {
  const bridge = window.catalystDesktop?.desktopUpdate;
  if (!bridge) return () => {};
  return bridge.onState((state) => callback(decodeDesktopUpdateState(state)));
}

export function decodeDesktopUpdateState(value: unknown): DesktopUpdateState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { state: "failed", retryable: true };
  }
  const record = value as Record<string, unknown>;
  if (record.state === "idle" || record.state === "checking") return { state: record.state };
  if (record.state === "failed") {
    return {
      state: "failed",
      retryable: true,
      ...(record.recoveryRequired === true ? { recoveryRequired: true as const } : {}),
    };
  }
  const version = decodedVersion(record);
  if (!version) return { state: "failed", retryable: true };
  if (
    record.state === "available"
    || record.state === "ready"
    || record.state === "installing"
    || record.state === "recovering"
    || record.state === "handoffUnknown"
  ) return { state: record.state, ...version };
  if (
    record.state === "downloading"
    && typeof record.progressPercent === "number"
    && Number.isFinite(record.progressPercent)
  ) {
    return {
      state: "downloading",
      ...version,
      progressPercent: Math.max(0, Math.min(100, Math.floor(record.progressPercent))),
    };
  }
  if (record.state === "confirming") {
    const readiness = decodeDesktopUpdateReadiness(record.readiness);
    if (readiness) return { state: "confirming", ...version, readiness };
  }
  return { state: "failed", retryable: true };
}

export function decodeDesktopUpdatePreferences(value: unknown): DesktopUpdatePreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid desktop update preferences.");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "automaticChecks,backgroundDownloads"
    || typeof record.automaticChecks !== "boolean"
    || typeof record.backgroundDownloads !== "boolean") {
    throw new TypeError("Invalid desktop update preferences.");
  }
  return {
    automaticChecks: record.automaticChecks,
    backgroundDownloads: record.backgroundDownloads,
  };
}

function decodedVersion(record: Record<string, unknown>): {
  version: string;
  releaseNotes?: string;
} | null {
  if (typeof record.version !== "string" || !VERSION.test(record.version)) return null;
  const releaseNotes = typeof record.releaseNotes === "string"
    && record.releaseNotes.length > 0
    && record.releaseNotes.length <= 4_000
    && !/[<>\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(record.releaseNotes)
      ? record.releaseNotes
      : undefined;
  return { version: record.version, ...(releaseNotes ? { releaseNotes } : {}) };
}

function decodeDesktopUpdateReadiness(value: unknown): DesktopUpdateReadiness | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || typeof record.complete !== "boolean"
    || !Array.isArray(record.categories) || record.categories.length > 16) return null;
  const categories = record.categories.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const entry = value as Record<string, unknown>;
    if (typeof entry.category !== "string"
      || !WORK_CATEGORIES.has(entry.category as DesktopUpdateWorkCategory)
      || !Number.isSafeInteger(entry.count)
      || (entry.count as number) <= 0
      || (entry.count as number) > 1_000_000) return [];
    return [{
      category: entry.category as DesktopUpdateWorkCategory,
      count: entry.count as number,
    }];
  });
  return categories.length === record.categories.length
    ? { schemaVersion: 1, complete: record.complete, categories }
    : null;
}
