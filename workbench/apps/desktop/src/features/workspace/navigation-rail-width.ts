// Boundary: persisted Workspace navigation width preference.

import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const DEFAULT_NAVIGATION_RAIL_WIDTH = 256;
export const MIN_NAVIGATION_RAIL_WIDTH = 200;
export const MAX_NAVIGATION_RAIL_WIDTH = 420;
export const NAVIGATION_RAIL_COLLAPSE_THRESHOLD = 120;

const STORAGE_KEY = "catalyst.navigation-rail.width.v1";

export function normalizeNavigationRailWidth(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_NAVIGATION_RAIL_WIDTH;
  return Math.min(
    MAX_NAVIGATION_RAIL_WIDTH,
    Math.max(MIN_NAVIGATION_RAIL_WIDTH, Math.round(value)),
  );
}

export function readStoredNavigationRailWidth(): number {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === null) return DEFAULT_NAVIGATION_RAIL_WIDTH;
    return normalizeNavigationRailWidth(Number.parseFloat(stored));
  } catch (error) {
    // error-policy: best-effort navigation width restoration cannot change workspace state
    recordBestEffortFailure("workspace.navigation-width.read", error);
    return DEFAULT_NAVIGATION_RAIL_WIDTH;
  }
}

export function storeNavigationRailWidth(value: number): number {
  const normalized = normalizeNavigationRailWidth(value);
  try {
    window.localStorage.setItem(STORAGE_KEY, String(normalized));
  } catch (error) {
    // error-policy: best-effort navigation width persistence cannot change workspace state
    recordBestEffortFailure("workspace.navigation-width.write", error);
  }
  return normalized;
}
