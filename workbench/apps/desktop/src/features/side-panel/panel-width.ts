import { recordBestEffortFailure } from "../../platform/error-diagnostics";

const PANEL_WIDTH_KEY = "catalyst.auxiliary-panel.width.v1";
const LEGACY_PANEL_WIDTH_KEY = "catalyst.right-panel.width.v2";
const MINIMUM_PANEL_WIDTH = 420;
const CONVERSATION_MINIMUM_WIDTH = 360;

export function readPanelWidth(maximum: number): number {
  const upper = normalizeMaximum(maximum);
  const fallback = defaultPanelWidth(upper);
  try {
    const stored = window.localStorage.getItem(PANEL_WIDTH_KEY);
    if (stored !== null) {
      const parsed = Number.parseInt(stored, 10);
      return clamp(
        Number.isFinite(parsed) ? parsed : fallback,
        MINIMUM_PANEL_WIDTH,
        upper,
      );
    }
    const legacy = Number.parseInt(
      window.localStorage.getItem(LEGACY_PANEL_WIDTH_KEY) ?? "",
      10,
    );
    if (!Number.isFinite(legacy)) return fallback;
    const migrated = clamp(legacy, MINIMUM_PANEL_WIDTH, upper);
    window.localStorage.setItem(PANEL_WIDTH_KEY, String(migrated));
    return migrated;
  } catch (error) {
    // error-policy: best-effort side-panel width restoration cannot change visible panel content
    recordBestEffortFailure("side-panel.width.read", error);
    return fallback;
  }
}

export function storePanelWidth(width: number, maximum: number): void {
  const upper = normalizeMaximum(maximum);
  const normalized = clamp(
    Number.isFinite(width) ? Math.round(width) : MINIMUM_PANEL_WIDTH,
    MINIMUM_PANEL_WIDTH,
    upper,
  );
  try {
    window.localStorage.setItem(PANEL_WIDTH_KEY, String(normalized));
  } catch (error) {
    // error-policy: best-effort side-panel width persistence cannot change visible panel content
    recordBestEffortFailure("side-panel.width.write", error);
  }
}

export function maximumPanelWidth(workspaceWidth: number): number {
  const finite = Number.isFinite(workspaceWidth) ? workspaceWidth : 0;
  return Math.max(
    MINIMUM_PANEL_WIDTH,
    Math.floor(Math.max(0, finite - CONVERSATION_MINIMUM_WIDTH)),
  );
}

function defaultPanelWidth(maximum: number): number {
  const shared = maximum + CONVERSATION_MINIMUM_WIDTH;
  return clamp(Math.round(shared * 0.5), 460, maximum);
}

function normalizeMaximum(maximum: number): number {
  return Number.isFinite(maximum)
    ? Math.max(MINIMUM_PANEL_WIDTH, Math.floor(maximum))
    : MINIMUM_PANEL_WIDTH;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
