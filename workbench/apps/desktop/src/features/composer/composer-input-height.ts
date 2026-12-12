// Boundary: persisted Composer input height preference.

import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const DEFAULT_COMPOSER_INPUT_HEIGHT = 44;
export const MIN_COMPOSER_INPUT_HEIGHT = 44;
// Only a guard against an absurd stored value: it must stay clear of the
// viewport cap so 60% of the window remains the height a drag can actually
// reach, even on a tall external display.
export const MAX_COMPOSER_INPUT_HEIGHT = 2000;
export const COMPOSER_INPUT_HEIGHT_STEP = 16;
// Composer.css caps growth at the same ratio through `--composer-input-max`.
// Both must move together, which `conversation-css.test.ts` checks statically.
export const COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO = 0.6;

const STORAGE_KEY = "catalyst.composer.input-height.v1";

export function normalizeComposerInputHeight(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_COMPOSER_INPUT_HEIGHT;
  return Math.min(
    MAX_COMPOSER_INPUT_HEIGHT,
    Math.max(MIN_COMPOSER_INPUT_HEIGHT, Math.round(value)),
  );
}

// A drag may not outgrow what the stylesheet will render, so a tall preference
// cannot survive into a short window as an unreachable height.
export function composerInputHeightLimit(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight)) return MAX_COMPOSER_INPUT_HEIGHT;
  return normalizeComposerInputHeight(
    viewportHeight * COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO,
  );
}

// `null` means the user never chose a height, which has to stay distinct from
// choosing the default: only a real preference may be written as an inline
// style, or it would outrank the per-surface defaults in the stylesheets.
export function readStoredComposerInputHeight(): number | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === null) return null;
    const parsed = Number.parseFloat(stored);
    if (!Number.isFinite(parsed)) return null;
    return normalizeComposerInputHeight(parsed);
  } catch (error) {
    // error-policy: best-effort composer height restoration cannot change draft state
    recordBestEffortFailure("composer.input-height.read", error);
    return null;
  }
}

export function storeComposerInputHeight(value: number): number {
  const normalized = normalizeComposerInputHeight(value);
  try {
    window.localStorage.setItem(STORAGE_KEY, String(normalized));
  } catch (error) {
    // error-policy: best-effort composer height persistence cannot change draft state
    recordBestEffortFailure("composer.input-height.write", error);
  }
  return normalized;
}

export function clearStoredComposerInputHeight(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    // error-policy: best-effort composer height reset cannot change draft state
    recordBestEffortFailure("composer.input-height.clear", error);
  }
}
