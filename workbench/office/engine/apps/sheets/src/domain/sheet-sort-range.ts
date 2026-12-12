import { formatAddress, parseAddress, parseRange, type RangeBounds } from './cell-address'
import { splitSheetRef, type SheetVisual } from './chart-visual'
import { inheritedCellFormatAt, semanticCellBorder, semanticCellFormat } from './sheet-format-state'
import { sheetNamesEqual } from './sheet-identity'
import { compareSortScalars } from './sort-range'
import { buildCataChartSeries } from './cata-chart-series'
import { parseCataChartType } from './cata-chart-types'
import type {
  CellBorderState,
  CellFormatState,
  SheetDataValidationState,
  WorkbookSnapshot,
  WorksheetState,
} from './workbook.types'

export interface SheetSortKey {
  readonly column: number
  readonly order: 'ascending' | 'descending'
}

export interface SheetSortResult {
  readonly changed: boolean
  readonly sheet: WorksheetState
}

interface RowCellState {
  readonly cell: WorksheetState['cells'][string] | undefined
  readonly style: CellFormatState | undefined
  readonly border: CellBorderState | undefined
  readonly hyperlink: NonNullable<WorksheetState['hyperlinks']>[string] | undefined
}

interface SortableRow {
  readonly sourceRow: number
  readonly cells: readonly RowCellState[]
}

function intersects(left: RangeBounds, right: RangeBounds): boolean {
  return (
    left.startRow <= right.endRow &&
    right.startRow <= left.endRow &&
    left.startColumn <= right.endColumn &&
    right.startColumn <= left.endColumn
  )
}

function contains(outer: RangeBounds, inner: RangeBounds): boolean {
  return (
    outer.startRow <= inner.startRow &&
    outer.startColumn <= inner.startColumn &&
    outer.endRow >= inner.endRow &&
    outer.endColumn >= inner.endColumn
  )
}

function reject(reason: string): never {
  throw new Error(`${reason} cannot be sorted safely`)
}

function chartReferenceIntersects(
  reference: string | undefined,
  sheet: WorksheetState,
  range: RangeBounds,
): boolean {
  if (reference === undefined) return false
  const parsed = splitSheetRef(reference)
  if (parsed === null || !sheetNamesEqual(parsed.sheetName, sheet.name)) return false
  try {
    return intersects(parseRange(parsed.range), range)
  } catch {
    return false
  }
}

function chartSourceIntersects(
  visual: SheetVisual,
  sheet: WorksheetState,
  range: RangeBounds,
): boolean {
  const source = visual.chart.cata?.source
  return source?.sheetId === sheet.id && intersects(source.dataRange, range)
}

function assertSupportedWorksheetState(sheet: WorksheetState, range: RangeBounds): void {
  for (const [address, value] of Object.entries(sheet.cells)) {
    const coordinate = parseAddress(address)
    if (
      value.formula !== undefined &&
      intersects(range, {
        ...coordinate,
        endRow: coordinate.row,
        endColumn: coordinate.column,
        startRow: coordinate.row,
        startColumn: coordinate.column,
      })
    ) {
      reject(`formula at ${address}`)
    }
  }
  for (const merge of sheet.merges ?? []) {
    if (intersects(range, parseRange(merge))) reject(`merge ${merge}`)
  }
  if (sheet.autoFilter !== undefined && intersects(range, sheet.autoFilter.range)) {
    reject('auto-filter')
  }
  for (let row = range.startRow; row <= range.endRow; row += 1) {
    const key = String(row + 1)
    if (sheet.rowHeights?.[key] !== undefined || sheet.hiddenRows?.[key] !== undefined) {
      reject(`row metadata at row ${row + 1}`)
    }
  }
  for (const image of sheet.images ?? []) {
    if (
      image.anchor.row >= range.startRow &&
      image.anchor.row <= range.endRow &&
      image.anchor.column >= range.startColumn &&
      image.anchor.column <= range.endColumn
    )
      reject(`image ${image.id}`)
  }
  for (const visual of sheet.visuals ?? []) {
    if (
      visual.anchor.fromRow <= range.endRow &&
      visual.anchor.toRow >= range.startRow &&
      visual.anchor.fromColumn <= range.endColumn &&
      visual.anchor.toColumn >= range.startColumn
    )
      reject(`drawing ${visual.id}`)
    const references = visual.chart.series.flatMap((series) =>
      [series.categoriesRef, series.valuesRef, series.bubbleSizeRef].filter(
        (reference): reference is string => reference !== undefined,
      ),
    )
    if (references.some((reference) => splitSheetRef(reference) === null)) {
      reject(`chart source ${visual.drawingId ?? visual.id}`)
    }
    const referenced = references.some((reference) =>
      chartReferenceIntersects(reference, sheet, range),
    )
    if (referenced && !chartSourceIntersects(visual, sheet, range)) {
      reject(`chart source ${visual.drawingId ?? visual.id}`)
    }
  }
}

function refreshSortedCharts(
  hostingSheet: WorksheetState,
  sourceSheet: WorksheetState,
  range: RangeBounds,
): SheetVisual[] | undefined {
  if ((hostingSheet.visuals?.length ?? 0) === 0)
    return hostingSheet.visuals as SheetVisual[] | undefined
  return hostingSheet.visuals!.map((visual) => {
    const references = visual.chart.series.flatMap((series) =>
      [series.categoriesRef, series.valuesRef, series.bubbleSizeRef].filter(
        (reference): reference is string => reference !== undefined,
      ),
    )
    if (references.some((reference) => splitSheetRef(reference) === null)) {
      reject(`chart source ${visual.drawingId ?? visual.id}`)
    }
    const referenced = references.some((reference) =>
      chartReferenceIntersects(reference, sourceSheet, range),
    )
    if (referenced && !chartSourceIntersects(visual, sourceSheet, range)) {
      reject(`chart source ${visual.drawingId ?? visual.id}`)
    }
    if (!chartSourceIntersects(visual, sourceSheet, range)) return visual
    const state = visual.chart.cata!
    const built = buildCataChartSeries(
      sourceSheet,
      state.source.dataRange,
      parseCataChartType(state.type),
      {
        firstRowAsHeader: state.source.firstRowAsHeader,
        firstColumnAsCategory: state.source.firstColumnAsCategory,
        useColumnAsSeries: state.source.useColumnAsSeries,
      },
    )
    return {
      ...visual,
      chart: {
        ...visual.chart,
        series: built.series.map((series) => ({
          ...series,
          categories: [...series.categories],
          values: [...series.values],
          ...(series.bubbleSizes === undefined ? {} : { bubbleSizes: [...series.bubbleSizes] }),
        })),
        cata: {
          ...state,
          source: {
            ...state.source,
            firstRowAsHeader: built.firstRowAsHeader,
            firstColumnAsCategory: built.firstColumnAsCategory,
            useColumnAsSeries: built.useColumnAsSeries,
          },
        },
      },
    }
  })
}

export function synchronizeChartsAfterSort(
  snapshot: WorkbookSnapshot,
  sourceSheetId: string,
  range: RangeBounds,
): void {
  const sourceSheet = snapshot.sheets.find((sheet) => sheet.id === sourceSheetId)
  if (sourceSheet === undefined) throw new Error(`unknown sorted sheet ${sourceSheetId}`)
  const sheets = snapshot.sheets as WorksheetState[]
  for (const [index, hostingSheet] of sheets.entries()) {
    const visuals = refreshSortedCharts(hostingSheet, sourceSheet, range)
    if (visuals !== hostingSheet.visuals) sheets[index] = { ...hostingSheet, visuals }
  }
}

function semanticStyle(value: CellFormatState | undefined): CellFormatState | undefined {
  const semantic = semanticCellFormat(value)
  return semantic === undefined ? undefined : (structuredClone(semantic) as CellFormatState)
}

function semanticBorder(value: CellBorderState | undefined): CellBorderState | undefined {
  const semantic = semanticCellBorder(value)
  return semantic === undefined ? undefined : (structuredClone(semantic) as CellBorderState)
}

function validationLiteralsAreSafe(validation: SheetDataValidationState): boolean {
  const first = validation.formula1
  const second = validation.formula2
  const numeric = (value: string | undefined): boolean =>
    value === undefined ||
    (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) &&
      Number.isFinite(Number(value)))
  if (validation.type === 'LIST' || validation.type === 'NONE') {
    return first === undefined && second === undefined
  }
  if (validation.type === 'DATE') {
    return (
      (first === undefined || /^\d{4}-\d{2}-\d{2}$/.test(first)) &&
      (second === undefined || /^\d{4}-\d{2}-\d{2}$/.test(second))
    )
  }
  if (validation.type === 'TIME') {
    return (
      (first === undefined || /^\d{2}:\d{2}(?::\d{2})?$/.test(first)) &&
      (second === undefined || /^\d{2}:\d{2}(?::\d{2})?$/.test(second))
    )
  }
  return numeric(first) && numeric(second)
}

function rowState(sheet: WorksheetState, range: RangeBounds, row: number): SortableRow {
  const cells: RowCellState[] = []
  for (let column = range.startColumn; column <= range.endColumn; column += 1) {
    const address = formatAddress(row, column)
    const directStyle = sheet.styles?.[address]
    const inherited =
      directStyle === undefined ? inheritedCellFormatAt(sheet, row, column) : undefined
    const effectiveStyle = directStyle ?? inherited?.style
    const effectiveBorder = sheet.cellBorders?.[address] ?? inherited?.border
    if (
      effectiveStyle?.persistence?.opaque === true ||
      effectiveBorder?.persistence?.opaque === true
    ) {
      reject(`opaque format at ${address}`)
    }
    cells.push({
      cell: sheet.cells[address] === undefined ? undefined : structuredClone(sheet.cells[address]),
      style: semanticStyle(effectiveStyle),
      border: semanticBorder(effectiveBorder),
      hyperlink:
        sheet.hyperlinks?.[address] === undefined
          ? undefined
          : structuredClone(sheet.hyperlinks[address]),
    })
  }
  return { sourceRow: row, cells }
}

function transformDataValidations(
  sheet: WorksheetState,
  range: RangeBounds,
  destinationBySource: ReadonlyMap<number, number>,
): readonly SheetDataValidationState[] | undefined {
  if (sheet.dataValidations === undefined) return undefined
  return sheet.dataValidations.map((validation) => {
    if (validation.target.mode === 'column') {
      if (
        validation.target.sheetId === sheet.id &&
        validation.target.columns.some(
          (column) =>
            column.startColumn <= range.endColumn && column.endColumn >= range.startColumn,
        )
      )
        reject(`column data validation ${validation.id}`)
      return validation
    }
    let touched = false
    const ranges: Array<{ sheetId: string; bounds: RangeBounds }> = []
    for (const target of validation.target.ranges) {
      if (target.sheetId !== sheet.id || !intersects(target.bounds, range)) {
        ranges.push(target)
        continue
      }
      touched = true
      if (
        validation.persistence?.opaque === true ||
        !contains(range, target.bounds) ||
        !validationLiteralsAreSafe(validation)
      )
        reject(`data validation ${validation.id}`)
      for (let row = target.bounds.startRow; row <= target.bounds.endRow; row += 1) {
        const destinationRow = destinationBySource.get(row)
        if (destinationRow === undefined) reject(`data validation ${validation.id}`)
        for (
          let column = target.bounds.startColumn;
          column <= target.bounds.endColumn;
          column += 1
        ) {
          ranges.push({
            sheetId: target.sheetId,
            bounds: {
              startRow: destinationRow,
              endRow: destinationRow,
              startColumn: column,
              endColumn: column,
            },
          })
        }
      }
    }
    return touched ? { ...validation, target: { mode: 'range' as const, ranges } } : validation
  })
}

/**
 * Builds and atomically applies one stable row permutation. The source sheet
 * is never mutated; unsupported address-bearing state fails before a clone is
 * returned.
 */
export function sortWorksheetRange(
  sheet: WorksheetState,
  range: RangeBounds,
  keys: readonly SheetSortKey[],
  hasHeader = false,
): SheetSortResult {
  if (keys.length === 0 || new Set(keys.map((key) => key.column)).size !== keys.length) {
    reject('empty or duplicate sort keys')
  }
  if (keys.some((key) => key.column < range.startColumn || key.column > range.endColumn)) {
    reject('sort key outside the range')
  }
  assertSupportedWorksheetState(sheet, range)

  const firstSortableRow = range.startRow + (hasHeader ? 1 : 0)
  const rows: SortableRow[] = []
  for (let row = firstSortableRow; row <= range.endRow; row += 1) {
    rows.push(rowState(sheet, range, row))
  }
  const sorted = rows.slice().sort((left, right) => {
    for (const key of keys) {
      const offset = key.column - range.startColumn
      const leftValue = left.cells[offset]?.cell?.value ?? null
      const rightValue = right.cells[offset]?.cell?.value ?? null
      const compared = compareSortScalars(leftValue, rightValue)
      if (compared !== 0) {
        return leftValue === null || rightValue === null || key.order === 'ascending'
          ? compared
          : -compared
      }
    }
    return left.sourceRow - right.sourceRow
  })
  if (sorted.every((row, index) => row.sourceRow === firstSortableRow + index)) {
    return { changed: false, sheet }
  }

  const destinationBySource = new Map<number, number>()
  sorted.forEach((row, index) => destinationBySource.set(row.sourceRow, firstSortableRow + index))
  const dataValidations = transformDataValidations(sheet, range, destinationBySource)
  const cells = { ...sheet.cells }
  const styles: Record<string, CellFormatState> = { ...sheet.styles }
  const borders: Record<string, CellBorderState> = { ...sheet.cellBorders }
  const hyperlinks = { ...sheet.hyperlinks }
  for (let row = firstSortableRow; row <= range.endRow; row += 1) {
    for (let column = range.startColumn; column <= range.endColumn; column += 1) {
      const address = formatAddress(row, column)
      delete cells[address]
      delete styles[address]
      delete borders[address]
      delete hyperlinks[address]
    }
  }
  sorted.forEach((source, rowOffset) => {
    const destinationRow = firstSortableRow + rowOffset
    source.cells.forEach((state, columnOffset) => {
      const column = range.startColumn + columnOffset
      const address = formatAddress(destinationRow, column)
      if (state.cell !== undefined) cells[address] = state.cell
      if (state.style !== undefined) styles[address] = state.style
      else if (inheritedCellFormatAt(sheet, destinationRow, column) !== undefined) {
        styles[address] = { persistence: { xfIndex: 0 } }
      }
      if (state.border !== undefined) borders[address] = state.border
      if (state.hyperlink !== undefined) hyperlinks[address] = state.hyperlink
    })
  })

  const sortedSheet: WorksheetState = {
    ...sheet,
    cells,
    styles: Object.keys(styles).length === 0 ? undefined : styles,
    cellBorders: Object.keys(borders).length === 0 ? undefined : borders,
    hyperlinks: Object.keys(hyperlinks).length === 0 ? undefined : hyperlinks,
    dataValidations,
  }
  return {
    changed: true,
    sheet: { ...sortedSheet, visuals: refreshSortedCharts(sortedSheet, sortedSheet, range) },
  }
}
