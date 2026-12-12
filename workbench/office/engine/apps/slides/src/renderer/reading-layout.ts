// Bound each Konva backing canvas, including Retina displays. CSS zoom can exceed this
// raster size without allocating a slide-sized bitmap for every zoom increment.
export const READING_CANVAS_PIXELS = 4 * 1024 * 1024
export const READING_CANVAS_EDGE = 4096

export function readingLayout(width: number, height: number, viewport: { w: number; h: number }, manualZoom: number | null, dpr: number) {
  const fit = Math.min(1, Math.max(1, viewport.w - 32) / width, Math.max(1, viewport.h - 32) / height)
  const zoom = manualZoom === null ? fit : Math.max(0.1, Math.min(3, manualZoom))
  const ratio = Number.isFinite(dpr) && dpr > 0 ? Math.max(1, dpr) : 1
  const rasterScale = Math.min(zoom, Math.sqrt(READING_CANVAS_PIXELS / (width * height)) / ratio,
    READING_CANVAS_EDGE / (width * ratio), READING_CANVAS_EDGE / (height * ratio))
  return { fit, zoom, width: width * zoom, height: height * zoom, rasterWidth: width * rasterScale, cssScale: zoom / rasterScale }
}
