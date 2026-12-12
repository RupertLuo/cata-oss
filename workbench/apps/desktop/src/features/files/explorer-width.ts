import { recordBestEffortFailure } from "../../platform/error-diagnostics";

const EXPLORER_WIDTH_KEY = "catalyst.workspace-explorer.width.v1";
const DEFAULT_EXPLORER_WIDTH = 320;
export const MINIMUM_EXPLORER_WIDTH = 220;
const CONVERSATION_MINIMUM_WIDTH = 360;
const EXPLORER_SHARE = 0.6;

export function maximumExplorerWidth(workspaceWidth: number): number {
  const finite = Number.isFinite(workspaceWidth) ? workspaceWidth : 0;
  return Math.max(
    MINIMUM_EXPLORER_WIDTH,
    Math.floor(Math.max(0, finite - CONVERSATION_MINIMUM_WIDTH) * EXPLORER_SHARE),
  );
}

export function readExplorerWidth(maximum: number): number {
  const upper = Math.max(MINIMUM_EXPLORER_WIDTH, maximum);
  try {
    const parsed = Number.parseInt(
      window.localStorage.getItem(EXPLORER_WIDTH_KEY) ?? "",
      10,
    );
    return clamp(
      Number.isFinite(parsed) ? parsed : DEFAULT_EXPLORER_WIDTH,
      upper,
    );
  } catch (error) {
    // error-policy: best-effort explorer width restoration cannot change workspace files
    recordBestEffortFailure("files.explorer-width.read", error);
    return clamp(DEFAULT_EXPLORER_WIDTH, upper);
  }
}

export function storeExplorerWidth(width: number, maximum: number): void {
  const upper = Math.max(MINIMUM_EXPLORER_WIDTH, maximum);
  const normalized = clamp(
    Number.isFinite(width) ? Math.round(width) : DEFAULT_EXPLORER_WIDTH,
    upper,
  );
  try {
    window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(normalized));
  } catch (error) {
    // error-policy: best-effort explorer width persistence cannot change workspace files
    recordBestEffortFailure("files.explorer-width.write", error);
  }
}

function clamp(width: number, maximum: number): number {
  return Math.min(maximum, Math.max(MINIMUM_EXPLORER_WIDTH, width));
}
