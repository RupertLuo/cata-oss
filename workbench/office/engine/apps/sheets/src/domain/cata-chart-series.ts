import { columnLabel, formatAddress, rangeCellCount, type RangeBounds } from './cell-address'
import type { ChartSeriesVisualState } from './chart-visual'
import type { CataChartTypeDescriptor } from './cata-chart-types'
import type { CellScalar, CellState, WorksheetState } from './workbook.types'

const MAX_SOURCE_CELLS = 2_000

export interface CataChartSeriesFlags {
  readonly firstRowAsHeader?: boolean | undefined
  readonly firstColumnAsCategory?: boolean | undefined
  readonly useColumnAsSeries?: boolean | undefined
}

export interface BuiltCataChartSeries extends ChartSeriesVisualState {
  readonly bubbleSizes?: number[] | undefined
  readonly bubbleSizeRef?: string | undefined
}

export interface CataChartSeriesBuild {
  readonly series: readonly BuiltCataChartSeries[]
  readonly firstRowAsHeader: boolean
  readonly firstColumnAsCategory: boolean
  readonly useColumnAsSeries: boolean
  readonly sourceReference: string
}

interface ResolvedChartSeriesFlags {
  readonly firstRowAsHeader: boolean
  readonly firstColumnAsCategory: boolean
  readonly useColumnAsSeries: boolean
}

interface DataVector {
  readonly name: string
  readonly values: readonly CellScalar[]
  readonly reference: string
}

function assertRange(range: RangeBounds): void {
  if (
    !Number.isSafeInteger(range.startRow) ||
    !Number.isSafeInteger(range.startColumn) ||
    !Number.isSafeInteger(range.endRow) ||
    !Number.isSafeInteger(range.endColumn) ||
    range.startRow < 0 ||
    range.startColumn < 0 ||
    range.endRow < range.startRow ||
    range.endColumn < range.startColumn ||
    range.endRow > 1_048_575 ||
    range.endColumn > 16_383
  ) {
    throw new Error('Chart source range is invalid.')
  }
  if (rangeCellCount(range) > MAX_SOURCE_CELLS) {
    throw new Error('Chart source range exceeds the 2,000-cell safety limit.')
  }
}

function assertVisible(sheet: WorksheetState, range: RangeBounds): void {
  for (let row = range.startRow; row <= range.endRow; row += 1) {
    if (sheet.hiddenRows?.[String(row + 1)] === true) {
      throw new Error(`Chart source contains hidden row ${row + 1}.`)
    }
  }
  for (let column = range.startColumn; column <= range.endColumn; column += 1) {
    const label = columnLabel(column)
    if (sheet.hiddenColumns?.[label] === true) {
      throw new Error(`Chart source contains hidden column ${label}.`)
    }
  }
}

function cellValue(cell: CellState | undefined): CellScalar {
  if (cell === undefined) return null
  return cell.formula === undefined ? cell.value : (cell.formulaCachedValue ?? cell.value)
}

function sourceValue(sheet: WorksheetState, row: number, column: number): CellScalar {
  return cellValue(sheet.cells[formatAddress(row, column)])
}

function isNumericText(value: string): boolean {
  return value.trim() !== '' && Number.isFinite(Number(value))
}

function isLabel(value: CellScalar): boolean {
  return typeof value === 'string' && value.trim() !== '' && !isNumericText(value)
}

function display(value: CellScalar): string {
  return value === null ? '' : String(value)
}

function numeric(value: CellScalar, context: string): number {
  if (value === null) return 0
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && isNumericText(value)) {
    throw new Error(`${context} contains numeric-looking text; chart values must be numeric cells.`)
  }
  throw new Error(`${context} contains a non-numeric chart value.`)
}

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/g, "''")}'`
}

function absoluteAddress(row: number, column: number): string {
  return `$${columnLabel(column)}$${row + 1}`
}

function reference(
  sheetName: string,
  startRow: number,
  startColumn: number,
  endRow = startRow,
  endColumn = startColumn,
): string {
  const first = absoluteAddress(startRow, startColumn)
  const last = absoluteAddress(endRow, endColumn)
  return `${quoteSheetName(sheetName)}!${first}${first === last ? '' : `:${last}`}`
}

function inferFlags(
  sheet: WorksheetState,
  range: RangeBounds,
  flags: CataChartSeriesFlags,
): ResolvedChartSeriesFlags {
  const firstRowAsHeader =
    flags.firstRowAsHeader ??
    Array.from({ length: range.endColumn - range.startColumn + 1 }, (_, offset) =>
      sourceValue(sheet, range.startRow, range.startColumn + offset),
    ).some(isLabel)
  const firstDataRow = range.startRow + (firstRowAsHeader ? 1 : 0)
  const firstColumnAsCategory =
    flags.firstColumnAsCategory ??
    Array.from({ length: Math.max(0, range.endRow - firstDataRow + 1) }, (_, offset) =>
      sourceValue(sheet, firstDataRow + offset, range.startColumn),
    ).some(isLabel)
  const height = range.endRow - range.startRow + 1
  const width = range.endColumn - range.startColumn + 1
  return {
    firstRowAsHeader,
    firstColumnAsCategory,
    useColumnAsSeries: flags.useColumnAsSeries ?? (width === 1 || height > width),
  }
}

function ordinarySeries(
  sheet: WorksheetState,
  range: RangeBounds,
  flags: ResolvedChartSeriesFlags,
): BuiltCataChartSeries[] {
  const output: BuiltCataChartSeries[] = []
  if (flags.useColumnAsSeries) {
    const firstDataRow = range.startRow + (flags.firstRowAsHeader ? 1 : 0)
    const firstSeriesColumn = range.startColumn + (flags.firstColumnAsCategory ? 1 : 0)
    const categories = flags.firstColumnAsCategory
      ? Array.from({ length: range.endRow - firstDataRow + 1 }, (_, offset) =>
          display(sourceValue(sheet, firstDataRow + offset, range.startColumn)),
        )
      : Array.from({ length: range.endRow - firstDataRow + 1 }, (_, index) => String(index + 1))
    const categoriesRef = flags.firstColumnAsCategory
      ? reference(sheet.name, firstDataRow, range.startColumn, range.endRow, range.startColumn)
      : undefined
    for (let column = firstSeriesColumn; column <= range.endColumn; column += 1) {
      const number = output.length + 1
      output.push({
        name: flags.firstRowAsHeader
          ? display(sourceValue(sheet, range.startRow, column)) || `Series ${number}`
          : `Series ${number}`,
        categories,
        values: Array.from({ length: range.endRow - firstDataRow + 1 }, (_, offset) =>
          numeric(sourceValue(sheet, firstDataRow + offset, column), `Series ${number}`),
        ),
        valuesRef: reference(sheet.name, firstDataRow, column, range.endRow, column),
        ...(categoriesRef === undefined ? {} : { categoriesRef }),
      })
    }
  } else {
    const firstDataColumn = range.startColumn + (flags.firstColumnAsCategory ? 1 : 0)
    const firstSeriesRow = range.startRow + (flags.firstRowAsHeader ? 1 : 0)
    const categories = flags.firstRowAsHeader
      ? Array.from({ length: range.endColumn - firstDataColumn + 1 }, (_, offset) =>
          display(sourceValue(sheet, range.startRow, firstDataColumn + offset)),
        )
      : Array.from({ length: range.endColumn - firstDataColumn + 1 }, (_, index) =>
          String(index + 1),
        )
    const categoriesRef = flags.firstRowAsHeader
      ? reference(sheet.name, range.startRow, firstDataColumn, range.startRow, range.endColumn)
      : undefined
    for (let row = firstSeriesRow; row <= range.endRow; row += 1) {
      const number = output.length + 1
      output.push({
        name: flags.firstColumnAsCategory
          ? display(sourceValue(sheet, row, range.startColumn)) || `Series ${number}`
          : `Series ${number}`,
        categories,
        values: Array.from({ length: range.endColumn - firstDataColumn + 1 }, (_, offset) =>
          numeric(sourceValue(sheet, row, firstDataColumn + offset), `Series ${number}`),
        ),
        valuesRef: reference(sheet.name, row, firstDataColumn, row, range.endColumn),
        ...(categoriesRef === undefined ? {} : { categoriesRef }),
      })
    }
  }
  if (output.length === 0 || output.some((entry) => entry.values.length === 0)) {
    throw new Error('Chart source range contains no usable series data.')
  }
  return output
}

function rawVectors(
  sheet: WorksheetState,
  range: RangeBounds,
  flags: ResolvedChartSeriesFlags,
): DataVector[] {
  if (flags.useColumnAsSeries) {
    const firstDataRow = range.startRow + (flags.firstRowAsHeader ? 1 : 0)
    return Array.from({ length: range.endColumn - range.startColumn + 1 }, (_, offset) => {
      const column = range.startColumn + offset
      return {
        name: flags.firstRowAsHeader
          ? display(sourceValue(sheet, range.startRow, column))
          : `Series ${offset + 1}`,
        values: Array.from({ length: range.endRow - firstDataRow + 1 }, (_, rowOffset) =>
          sourceValue(sheet, firstDataRow + rowOffset, column),
        ),
        reference: reference(sheet.name, firstDataRow, column, range.endRow, column),
      }
    })
  }
  const firstDataColumn = range.startColumn + (flags.firstColumnAsCategory ? 1 : 0)
  const firstDataRow = range.startRow + (flags.firstRowAsHeader ? 1 : 0)
  return Array.from({ length: range.endRow - firstDataRow + 1 }, (_, offset) => {
    const row = firstDataRow + offset
    return {
      name: flags.firstColumnAsCategory
        ? display(sourceValue(sheet, row, range.startColumn))
        : `Series ${offset + 1}`,
      values: Array.from({ length: range.endColumn - firstDataColumn + 1 }, (_, columnOffset) =>
        sourceValue(sheet, row, firstDataColumn + columnOffset),
      ),
      reference: reference(sheet.name, row, firstDataColumn, row, range.endColumn),
    }
  })
}

function numericVector(vector: DataVector, context: string): number[] {
  return vector.values.map((value) => numeric(value, context))
}

function xySeries(
  sheet: WorksheetState,
  range: RangeBounds,
  flags: ResolvedChartSeriesFlags,
  bubble: boolean,
): BuiltCataChartSeries[] {
  const all = rawVectors(sheet, range, flags)
  const groupSize = bubble ? 3 : 2
  const commonX = flags.firstColumnAsCategory && flags.useColumnAsSeries ? all.shift() : undefined
  const stride = commonX === undefined ? groupSize : groupSize - 1
  if (all.length === 0 || all.length % stride !== 0) {
    throw new Error(
      `${bubble ? 'Bubble' : 'Scatter'} chart source requires ${groupSize} vectors per series${commonX === undefined ? '' : ' (or one shared X vector)'}.`,
    )
  }
  const output: BuiltCataChartSeries[] = []
  for (let index = 0; index < all.length; index += stride) {
    const x = commonX ?? all[index]!
    const y = all[index + (commonX === undefined ? 1 : 0)]!
    const size = bubble ? all[index + (commonX === undefined ? 2 : 1)]! : undefined
    const xValues = numericVector(x, `Scatter X series ${output.length + 1}`)
    output.push({
      name: y.name || `Series ${output.length + 1}`,
      categories: xValues.map(String),
      values: numericVector(y, `Series ${output.length + 1}`),
      categoriesRef: x.reference,
      valuesRef: y.reference,
      ...(size === undefined
        ? {}
        : {
            bubbleSizes: numericVector(size, `Bubble size series ${output.length + 1}`),
            bubbleSizeRef: size.reference,
          }),
    })
  }
  return output
}

function assertFamilyCardinality(
  type: CataChartTypeDescriptor,
  series: readonly BuiltCataChartSeries[],
): void {
  if (type.singleSeries === true && series.length !== 1) {
    throw new Error(`${type.name} requires a single series.`)
  }
  if (type.stockSeriesCount !== undefined && series.length !== type.stockSeriesCount) {
    throw new Error(`${type.name} requires ${type.stockSeriesCount} series.`)
  }
  if (type.family === 'wordCloud' && series.length !== 1) {
    throw new Error('wordCloud requires a single series.')
  }
  if (type.family === 'combo' && series.length < 2) {
    throw new Error(`${type.name} requires at least 2 series.`)
  }
}

export function buildCataChartSeries(
  sheet: WorksheetState,
  range: RangeBounds,
  type: CataChartTypeDescriptor,
  requestedFlags: CataChartSeriesFlags = {},
): CataChartSeriesBuild {
  assertRange(range)
  assertVisible(sheet, range)
  const flags = inferFlags(sheet, range, requestedFlags)
  const series =
    type.family === 'scatter' || type.family === 'bubble'
      ? xySeries(sheet, range, flags, type.family === 'bubble')
      : ordinarySeries(sheet, range, flags)
  assertFamilyCardinality(type, series)
  return {
    series,
    ...flags,
    sourceReference: reference(
      sheet.name,
      range.startRow,
      range.startColumn,
      range.endRow,
      range.endColumn,
    ),
  }
}
