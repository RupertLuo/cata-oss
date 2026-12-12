/** Opening policy is narrowed by the Workbench caller and enforced by Main. */
export function normalizeEditorOpenOptions(value) {
  if (value === undefined) return Object.freeze({ readOnly: false });
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => !["readOnly", "expectedDigest", "anchor"].includes(key),
    ) ||
    typeof value.readOnly !== "boolean"
  )
    throw new TypeError("Invalid Office opening policy");
  const { readOnly, expectedDigest, anchor } = value;
  if (
    expectedDigest !== undefined &&
    (!readOnly ||
      typeof expectedDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(expectedDigest))
  )
    throw new TypeError("Invalid Office source digest");
  if (anchor !== undefined) {
    if (
      !readOnly ||
      !anchor ||
      typeof anchor !== "object" ||
      Array.isArray(anchor) ||
      Object.keys(anchor).some(
        (key) => !["sheet", "row", "column", "page", "quote"].includes(key),
      ) ||
      (anchor.quote !== undefined &&
        (typeof anchor.quote !== "string" || !anchor.quote.trim() || anchor.quote.length > 2000)) ||
      (anchor.sheet !== undefined &&
        (typeof anchor.sheet !== "string" ||
          !anchor.sheet.length ||
          anchor.sheet.length > 255)) ||
      (anchor.row !== undefined &&
        (!Number.isInteger(anchor.row) ||
          anchor.row < 1 ||
          anchor.row > 1048576)) ||
      (anchor.column !== undefined &&
        (!Number.isInteger(anchor.column) ||
          anchor.column < 1 ||
          anchor.column > 16384)) ||
      (anchor.page !== undefined &&
        (!Number.isInteger(anchor.page) ||
          anchor.page < 1 ||
          anchor.page > 100000))
    )
      throw new TypeError("Invalid Office source location");
  }
  return Object.freeze({
    readOnly,
    ...(expectedDigest === undefined ? {} : { expectedDigest }),
    ...(anchor === undefined ? {} : { anchor: Object.freeze({ ...anchor }) }),
  });
}
