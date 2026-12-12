import type {
  CellBorderState,
  CellFormatState,
  InheritedCellFormatState,
  WorksheetState,
} from './workbook.types'

export function inheritedCellFormatAt(
  sheet: WorksheetState,
  row: number,
  column: number,
): InheritedCellFormatState | undefined {
  const rowFormat = sheet.formatInheritance?.rows?.[String(row)]
  if (rowFormat !== undefined) return rowFormat
  return sheet.formatInheritance?.columns?.find(
    (entry) => column >= entry.startColumn && column <= entry.endColumn,
  )
}

export function semanticCellFormat(
  value: CellFormatState | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined
  const { persistence: _persistence, ...format } = value
  if (format.numberFormat === 'General') delete (format as { numberFormat?: string }).numberFormat
  return Object.keys(format).length === 0 ? undefined : format
}

export function semanticCellBorder(
  value: CellBorderState | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined
  const { persistence: _persistence, ...border } = value
  return Object.keys(border).length === 0 ? undefined : border
}

export function cellFormatSemanticallyEqual(
  left: CellFormatState | undefined,
  right: CellFormatState | undefined,
): boolean {
  return (
    JSON.stringify(stableValue(semanticCellFormat(left))) ===
    JSON.stringify(stableValue(semanticCellFormat(right)))
  )
}

export function cellBorderSemanticallyEqual(
  left: CellBorderState | undefined,
  right: CellBorderState | undefined,
): boolean {
  return (
    JSON.stringify(stableValue(semanticCellBorder(left))) ===
    JSON.stringify(stableValue(semanticCellBorder(right)))
  )
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Readonly<Record<string, unknown>>)
      .sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([key, entry]) => [key, stableValue(entry)]),
  )
}
