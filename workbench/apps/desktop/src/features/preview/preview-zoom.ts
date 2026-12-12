export const MIN_PREVIEW_ZOOM = 0.25;
export const MAX_PREVIEW_ZOOM = 4;

const MAX_WHEEL_DELTA = 40;
const WHEEL_ZOOM_SENSITIVITY = 0.0015;

export function clampPreviewZoom(value: number): number {
  return Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, value));
}

export function formatPreviewZoomPercent(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

export function parsePreviewZoomPercent(draft: string): number | null {
  const match = /^(\d+)%?$/u.exec(draft.trim());
  if (!match) return null;
  const percent = Number(match[1]);
  if (!Number.isFinite(percent)) return null;
  return clampPreviewZoom(percent / 100);
}

function wheelDeltaPixels(deltaY: number, deltaMode: number): number {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return deltaY * 16;
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) return deltaY * 120;
  return deltaY;
}

export function previewZoomFromWheel(
  currentZoom: number,
  deltaY: number,
  deltaMode: number,
): number {
  const pixelDelta = wheelDeltaPixels(deltaY, deltaMode);
  const clampedDelta = Math.min(MAX_WHEEL_DELTA, Math.max(-MAX_WHEEL_DELTA, pixelDelta));
  if (clampedDelta === 0) return currentZoom;
  return clampPreviewZoom(currentZoom * Math.exp(-clampedDelta * WHEEL_ZOOM_SENSITIVITY));
}
