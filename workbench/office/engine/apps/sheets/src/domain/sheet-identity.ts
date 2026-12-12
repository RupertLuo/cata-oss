const OOXML_MAX_SHEET_ID = 4_294_967_295n

export function parseOoxmlSheetId(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`Worksheet sheetId "${value}" is outside the OOXML UInt32 domain.`)
  }
  const numeric = BigInt(value)
  if (numeric < 1n || numeric > OOXML_MAX_SHEET_ID) {
    throw new Error(`Worksheet sheetId "${value}" is outside the OOXML UInt32 domain.`)
  }
  return Number(numeric)
}

export function assertStableNumericSheetIds(
  sheets: readonly { readonly id: string }[],
): void {
  for (const sheet of sheets) {
    const match = /^sheet-([0-9]+)$/.exec(sheet.id)
    if (match !== null) parseOoxmlSheetId(match[1]!)
  }
}

/**
 * Deterministic, locale-independent worksheet-name fold.
 *
 * Per-code-point Unicode uppercase followed by lowercase captures the stable
 * multi-character folds needed by spreadsheet names (for example ß/SS and
 * sigma/final-sigma). U+0131 is deliberately retained so invariant ASCII I is
 * not accidentally made equivalent to Turkish dotless-i. NFC handles
 * canonical equivalents; this deliberately does not apply compatibility
 * normalization.
 */
export function sheetNameKey(name: string): string {
  return [...name.normalize('NFC')]
    .map((character) => character === '\u0131'
      ? character
      : character.toUpperCase().toLowerCase())
    .join('')
    .normalize('NFC')
}

export function sheetNamesEqual(left: string, right: string): boolean {
  return sheetNameKey(left) === sheetNameKey(right)
}

/** Native XLSX sheetId values are retained as logical `sheet-N` ids. New ids
 * therefore follow the largest retained numeric id, not the current tab count. */
export function nextNumericSheetId(sheets: readonly { readonly id: string }[]): string {
  assertStableNumericSheetIds(sheets)
  let maximum = 0n
  for (const sheet of sheets) {
    const match = /^sheet-([0-9]+)$/.exec(sheet.id)
    if (match === null) continue
    const value = BigInt(match[1]!)
    if (value > maximum) maximum = value
  }
  if (maximum >= OOXML_MAX_SHEET_ID) {
    throw new Error('Cannot allocate a worksheet id beyond the OOXML UInt32 domain.')
  }
  return `sheet-${maximum + 1n}`
}
