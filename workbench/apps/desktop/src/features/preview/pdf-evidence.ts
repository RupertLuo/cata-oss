export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}
export interface PdfQuoteBox {
  left: number;
  top: number;
  width: number;
  height: number;
}
const normalized = (value: string) =>
  value.normalize("NFKC").replace(/\s+/g, "");

// Match the actual PDF text before marking it. No rectangles are guessed from an LLM quote.
export function pdfQuoteBoxes(
  items: PdfTextItem[],
  quote: string,
  transform: number[],
): PdfQuoteBox[] {
  if (
    items.length > 20000 ||
    quote.length > 2000 ||
    transform.length !== 6 ||
    !transform.every(Number.isFinite)
  )
    return [];
  const needle = normalized(quote);
  if (!needle) return [];
  let offset = 0;
  const spans = items.map((item) => {
    const start = offset;
    offset += normalized(item.str).length;
    return { item, start, end: offset };
  });
  if (offset > 500000) return [];
  const text = items.map((item) => normalized(item.str)).join("");
  const start = text.indexOf(needle);
  if (start < 0) return [];
  const [a, b, c, d, e, f] = transform;
  return spans
    .filter((span) => span.end > start && span.start < start + needle.length)
    .flatMap(({ item }) => {
      const x = item.transform[4],
        y = item.transform[5],
        h = Math.abs(item.height);
      if (![x, y, h, item.width].every(Number.isFinite)) return [];
      const length = Math.hypot(item.transform[0], item.transform[1]);
      if (!Number.isFinite(length) || length === 0 || h === 0) return [];
      const ux = item.transform[0] / length,
        uy = item.transform[1] / length;
      const points = [
        [0, -h * 0.2],
        [item.width, -h * 0.2],
        [0, h * 0.8],
        [item.width, h * 0.8],
      ].map(([along, above]) => {
        const px = x + ux * along - uy * above,
          py = y + uy * along + ux * above;
        return [a * px + c * py + e, b * px + d * py + f];
      });
      const xs = points.map((point) => point[0]),
        ys = points.map((point) => point[1]);
      return [
        {
          left: Math.min(...xs),
          top: Math.min(...ys),
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
        },
      ];
    });
}
