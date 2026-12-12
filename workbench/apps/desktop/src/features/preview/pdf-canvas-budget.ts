const MAX_CSS_PAGE_DIMENSION = 4_096;
const MAX_CANVAS_DIMENSION = 8_192;
const MAX_CANVAS_PIXELS = 32 * 1_024 * 1_024;

export function boundedPdfScale({
  height,
  requestedScale,
  width,
}: {
  height: number;
  requestedScale: number;
  width: number;
}): number {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error("pdf_page_dimensions_invalid");
  }
  return Math.min(
    requestedScale,
    MAX_CSS_PAGE_DIMENSION / width,
    MAX_CSS_PAGE_DIMENSION / height,
  );
}

export function boundedPdfOutputScale({
  desiredScale,
  height,
  maxPixels = MAX_CANVAS_PIXELS,
  width,
}: {
  desiredScale: number;
  height: number;
  maxPixels?: number;
  width: number;
}): number {
  if (
    ![width, height, desiredScale, maxPixels].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    desiredScale <= 0 ||
    maxPixels <= 0
  ) {
    throw new Error("pdf_canvas_dimensions_invalid");
  }
  return Math.min(
    Math.max(1, desiredScale),
    MAX_CANVAS_DIMENSION / width,
    MAX_CANVAS_DIMENSION / height,
    Math.sqrt(Math.min(MAX_CANVAS_PIXELS, maxPixels) / (width * height)),
  );
}

export const PDF_MAX_IMAGE_PIXELS = MAX_CANVAS_PIXELS;
export const PDF_MAX_CANVAS_AREA_BYTES = MAX_CANVAS_PIXELS * 4;
