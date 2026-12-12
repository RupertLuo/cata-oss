/// Writes a declarative filter snapshot into worksheet XML: the
/// `<autoFilter>` element (with per-column value / custom criteria) plus row
/// visibility inside the filter's row span. Unsupported criteria fail closed.


export class FilterEditError extends Error {}

interface CellArea {
  readonly startRow: number
  readonly endRow: number
  readonly startColumn: number
  readonly endColumn: number
}

export interface FilterColumnState {
  readonly colId: number
  readonly values?: readonly string[] | undefined
  readonly blank?: boolean | undefined
  readonly customs?:
    | {
        readonly and?: boolean | undefined
        readonly filters: readonly {
          readonly val: string | number
          readonly operator?: string | undefined
        }[]
      }
    | undefined
}

export interface SheetFilterState {
  readonly sheetName: string
  readonly filter: {
    readonly range: CellArea
    readonly columns: readonly FilterColumnState[]
  } | null
  readonly hiddenRows: readonly number[]
  readonly visibilityRange: CellArea
}

export interface FilterOwnershipMetadata {
  readonly id: string
  readonly range: CellArea
  readonly headerRange: CellArea
  readonly columns?: ImportedAutoFilterState['columns'] | undefined
  readonly manualHiddenRows: readonly number[]
  readonly filterHiddenRows: readonly number[]
}

export interface ImportedAutoFilterState {
  readonly id: string
  readonly range: CellArea
  readonly headerRange: CellArea
  readonly columns: readonly {
    readonly column: number
    readonly visibleValues: readonly string[]
  }[]
  readonly manualHiddenRows: readonly number[]
  readonly filterHiddenRows: readonly number[]
  readonly persistence?:
    | {
        readonly opaqueHiddenRowOwnership?: boolean | undefined
        readonly metadataBackedOpaque?: true | undefined
      }
    | undefined
}

export function parseAutoFilter(
  worksheetXml: string,
  sheetId: string,
  metadata?: FilterOwnershipMetadata,
): ImportedAutoFilterState | undefined {
  const element = /<autoFilter\b[^>]*\/>|<autoFilter\b[^>]*>[\s\S]*?<\/autoFilter>/.exec(
    worksheetXml,
  )?.[0]
  if (element === undefined) {
    if (metadata !== undefined)
      throw new FilterEditError('Filter metadata has no native autoFilter.')
    return undefined
  }
  const reference = attribute(element, 'ref')
  if (reference === undefined) throw new FilterEditError('Native autoFilter has no range.')
  const nativeRange = parseRef(reference)
  const ownershipRange = metadata?.range ?? nativeRange
  const hiddenRows = [
    ...worksheetXml.matchAll(/<row\b[^>]*\br="([1-9][0-9]*)"[^>]*\bhidden="(?:1|true)"[^>]*\/?>/g),
  ]
    .map((match) => Number(match[1]) - 1)
    .filter((row) => row >= ownershipRange.startRow && row <= ownershipRange.endRow)
    .sort((left, right) => left - right)
  let unsupported = /<customFilters\b|<top10\b|<dynamicFilter\b|<colorFilter\b|<iconFilter\b/.test(
    element,
  )
  const opening = /^<autoFilter\b[^>]*>/.exec(element)?.[0] ?? element
  unsupported ||= hasUnknownAttributes(opening, new Set(['ref']))
  const columns: ImportedAutoFilterState['columns'][number][] = []
  for (const match of element.matchAll(/<filterColumn\b[^>]*>([\s\S]*?)<\/filterColumn>/g)) {
    unsupported ||= hasUnknownAttributes(
      match[0].slice(0, match[0].indexOf('>') + 1),
      new Set(['colId']),
    )
    const colId = Number(attribute(match[0], 'colId'))
    if (
      !Number.isSafeInteger(colId) ||
      colId < 0 ||
      nativeRange.startColumn + colId > nativeRange.endColumn
    ) {
      throw new FilterEditError('Native filter column is outside its range.')
    }
    const body = match[1] ?? ''
    const filters = /<filters\b[^>]*>([\s\S]*?)<\/filters>|<filters\b[^>]*\/>/.exec(body)?.[0]
    if (filters === undefined) {
      unsupported = true
      continue
    }
    unsupported ||= body.replace(filters, '').trim().length > 0
    unsupported ||= hasUnknownAttributes(
      filters.slice(0, filters.indexOf('>') + 1),
      new Set(['blank']),
    )
    for (const filterElement of filters.match(/<filter\b[^>]*\/?>/g) ?? []) {
      unsupported ||= hasUnknownAttributes(filterElement, new Set(['val']))
    }
    const filterBody = /^<filters\b[^>]*>([\s\S]*?)<\/filters>$/.exec(filters)?.[1] ?? ''
    unsupported ||= filterBody.replace(/<filter\b[^>]*\/?>/g, '').trim().length > 0
    const values = [...filters.matchAll(/<filter\b[^>]*\bval="([^"]*)"[^>]*\/?>/g)].map((value) =>
      decodeXml(value[1] ?? ''),
    )
    if (/\bblank="(?:1|true)"/.test(filters)) values.unshift('')
    columns.push({ column: nativeRange.startColumn + colId, visibleValues: values })
  }
  if (metadata === undefined) {
    return {
      id: `filter:${sheetId}`,
      range: nativeRange,
      headerRange: { ...nativeRange, endRow: nativeRange.startRow },
      columns,
      manualHiddenRows: hiddenRows,
      filterHiddenRows: [],
      persistence: { opaqueHiddenRowOwnership: true },
    }
  }
  const expectedNative = { ...metadata.range, startRow: metadata.headerRange.endRow }
  if (
    expectedNative.startRow !== nativeRange.startRow ||
    expectedNative.startColumn !== nativeRange.startColumn ||
    expectedNative.endRow !== nativeRange.endRow ||
    expectedNative.endColumn !== nativeRange.endColumn
  ) {
    throw new FilterEditError('Filter metadata does not match the native autoFilter range.')
  }
  const union = [...new Set([...metadata.manualHiddenRows, ...metadata.filterHiddenRows])].sort(
    (left, right) => left - right,
  )
  if (JSON.stringify(union) !== JSON.stringify(hiddenRows)) {
    throw new FilterEditError('Filter metadata hidden-row ownership does not match the worksheet.')
  }
  return {
    id: metadata.id,
    range: metadata.range,
    headerRange: metadata.headerRange,
    columns: unsupported ? (metadata.columns ?? columns) : columns,
    manualHiddenRows: metadata.manualHiddenRows,
    filterHiddenRows: metadata.filterHiddenRows,
    ...(unsupported
      ? { persistence: { opaqueHiddenRowOwnership: true, metadataBackedOpaque: true as const } }
      : {}),
  }
}

function hasUnknownAttributes(element: string, allowed: ReadonlySet<string>): boolean {
  return [...element.matchAll(/([A-Za-z_:][A-Za-z0-9_.:-]*)="[^"]*"/g)].some(
    (match) => !allowed.has(match[1] ?? ''),
  )
}

function attribute(element: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(element)?.[1]
}

function parseRef(reference: string): CellArea {
  const match = /^([A-Z]{1,3})([1-9][0-9]*):([A-Z]{1,3})([1-9][0-9]*)$/.exec(
    reference.replaceAll('$', '').toUpperCase(),
  )
  if (match === null) throw new FilterEditError(`Unsupported autoFilter range "${reference}".`)
  const startColumn = lettersToColumn(match[1]!)
  const endColumn = lettersToColumn(match[3]!)
  const startRow = Number(match[2]) - 1
  const endRow = Number(match[4]) - 1
  if (endRow < startRow || endColumn < startColumn || endRow > 1_048_575 || endColumn > 16_383) {
    throw new FilterEditError(`Unsupported autoFilter range "${reference}".`)
  }
  return { startRow, startColumn, endRow, endColumn }
}

function lettersToColumn(label: string): number {
  let value = 0
  for (const character of label) value = value * 26 + character.charCodeAt(0) - 64
  return value - 1
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

const CUSTOM_OPERATORS = new Set([
  'equal',
  'notEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual',
])

export function applyFilterState(worksheetXml: string, state: SheetFilterState): string {
  const element = state.filter === null ? '' : serializeAutoFilter(state.filter)
  const existing = /<autoFilter\b[^>]*\/>|<autoFilter\b[^>]*>[\s\S]*?<\/autoFilter>/.exec(
    worksheetXml,
  )
  let xml = worksheetXml
  if (existing) {
    xml =
      worksheetXml.slice(0, existing.index) +
      element +
      worksheetXml.slice(existing.index + existing[0].length)
  } else if (element !== '') {
    xml = insertAfterSheetData(worksheetXml, element)
  }
  return applyRowVisibility(xml, state.visibilityRange, new Set(state.hiddenRows))
}

function serializeAutoFilter(filter: NonNullable<SheetFilterState['filter']>): string {
  const ref = toRef(filter.range)
  const columns = [...filter.columns]
    .sort((left, right) => left.colId - right.colId)
    .map(serializeFilterColumn)
    .join('')
  return columns === ''
    ? `<autoFilter ref="${ref}"/>`
    : `<autoFilter ref="${ref}">${columns}</autoFilter>`
}

function serializeFilterColumn(column: FilterColumnState): string {
  const parts: string[] = []
  if (column.values !== undefined || column.blank) {
    const blank = column.blank ? ' blank="1"' : ''
    const values = (column.values ?? [])
      .map((value) => `<filter val="${escapeXmlAttribute(value)}"/>`)
      .join('')
    parts.push(`<filters${blank}>${values}</filters>`)
  }
  if (column.customs) {
    for (const custom of column.customs.filters) {
      if (custom.operator !== undefined && !CUSTOM_OPERATORS.has(custom.operator)) {
        throw new FilterEditError(
          `Filter condition "${custom.operator}" cannot be saved as XLSX yet.`,
        )
      }
    }
    const and = column.customs.and ? ' and="1"' : ''
    const filters = column.customs.filters
      .map((custom) => {
        const operator =
          custom.operator === undefined || custom.operator === 'equal'
            ? ''
            : ` operator="${custom.operator}"`
        return `<customFilter${operator} val="${escapeXmlAttribute(String(custom.val))}"/>`
      })
      .join('')
    parts.push(`<customFilters${and}>${filters}</customFilters>`)
  }
  if (parts.length === 0) return ''
  return `<filterColumn colId="${column.colId}">${parts.join('')}</filterColumn>`
}

/// Schema order places autoFilter after sheetData (and after the protection
/// block when present).
function insertAfterSheetData(worksheetXml: string, element: string): string {
  let insertAt = -1
  for (const pattern of [
    /<sheetData\s*\/>|<\/sheetData>/,
    /<sheetProtection\b[^>]*\/>/,
    /<protectedRanges\b[^>]*\/>|<\/protectedRanges>/,
    /<\/scenarios>/,
  ]) {
    const match = pattern.exec(worksheetXml)
    if (match) insertAt = Math.max(insertAt, match.index + match[0].length)
  }
  if (insertAt < 0) throw new FilterEditError('Worksheet has no sheetData element.')
  return worksheetXml.slice(0, insertAt) + element + worksheetXml.slice(insertAt)
}

/// Declarative row visibility inside the filter's data rows: listed rows are
/// hidden, every other row in the span is unhidden (matching how Excel
/// re-evaluates a filter). The header row is never touched.
function applyRowVisibility(
  worksheetXml: string,
  range: CellArea,
  hiddenRows: ReadonlySet<number>,
): string {
  const firstDataRow = range.startRow + 1
  const seen = new Set<number>()
  let xml = worksheetXml.replace(
    /<row\b([^>]*?)(\/>|>)/g,
    (full, attributes: string, close: string) => {
      const rowNumber = /(?:^|\s)r="([0-9]+)"/.exec(attributes)?.[1]
      if (rowNumber === undefined) return full
      const rowIndex = Number(rowNumber) - 1
      if (rowIndex < firstDataRow || rowIndex > range.endRow) return full
      seen.add(rowIndex)
      const withoutHidden = attributes.replace(/\s*hidden="[^"]*"/, '')
      const hidden = hiddenRows.has(rowIndex) ? ' hidden="1"' : ''
      return `<row${withoutHidden}${hidden}${close}`
    },
  )
  const missing = [...hiddenRows]
    .filter(
      (rowIndex) => !seen.has(rowIndex) && rowIndex >= firstDataRow && rowIndex <= range.endRow,
    )
    .sort((left, right) => left - right)
  for (const rowIndex of missing) {
    xml = insertEmptyHiddenRow(xml, rowIndex + 1)
  }
  return xml
}

function insertEmptyHiddenRow(worksheetXml: string, rowNumber: number): string {
  const newRow = `<row r="${rowNumber}" hidden="1"/>`
  const rowStartPattern = /<row\b[^>]*?\br="([1-9][0-9]*)"/g
  let match: RegExpExecArray | null
  while ((match = rowStartPattern.exec(worksheetXml)) !== null) {
    if (Number(match[1]) > rowNumber) {
      return worksheetXml.slice(0, match.index) + newRow + worksheetXml.slice(match.index)
    }
  }
  if (worksheetXml.includes('</sheetData>')) {
    return worksheetXml.replace('</sheetData>', () => `${newRow}</sheetData>`)
  }
  const emptySheetData = /<sheetData\s*\/>/
  if (emptySheetData.test(worksheetXml)) {
    return worksheetXml.replace(emptySheetData, () => `<sheetData>${newRow}</sheetData>`)
  }
  throw new FilterEditError('Worksheet has no sheetData element.')
}

function toRef(range: CellArea): string {
  return (
    `${columnToLetters(range.startColumn)}${range.startRow + 1}` +
    `:${columnToLetters(range.endColumn)}${range.endRow + 1}`
  )
}

function columnToLetters(column: number): string {
  let letters = ''
  let remaining = column + 1
  while (remaining > 0) {
    remaining -= 1
    letters = String.fromCharCode(65 + (remaining % 26)) + letters
    remaining = Math.floor(remaining / 26)
  }
  return letters
}

function escapeXmlAttribute(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}
