/** Original spreadsheet coordinates, including header rows; never a filtered table index. */
export interface TableEvidenceAnchor {
  sheet?: string;
  row: number;
  column?: number;
}

export function isTableEvidenceAnchor(
  value: unknown,
): value is TableEvidenceAnchor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const anchor = value as Record<string, unknown>;
  return (
    Object.keys(anchor).every((key) =>
      ["sheet", "row", "column"].includes(key),
    ) &&
    (anchor.sheet === undefined ||
      (typeof anchor.sheet === "string" &&
        anchor.sheet.trim().length > 0 &&
        anchor.sheet.length <= 128)) &&
    Number.isInteger(anchor.row) &&
    Number(anchor.row) >= 1 &&
    Number(anchor.row) <= 1048576 &&
    (anchor.column === undefined ||
      (Number.isInteger(anchor.column) &&
        Number(anchor.column) >= 1 &&
        Number(anchor.column) <= 16384))
  );
}
