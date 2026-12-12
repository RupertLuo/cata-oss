import {
  expandToPrimitiveOps,
  formatOpLabel,
  isLayoutOp,
  isStructuralOp,
  layoutOpLabel,
  parseWorkbookCommandBatch,
  structuralOpLabel,
  type CellFormatPatch,
  type FormatRangeOperation,
  type LayoutOperation,
  type StructuralOperation,
} from './workbook-dsl'
import {
  columnIndex,
  columnLabel,
  formatAddress,
  parseAddress,
  parseRange,
  rangeAddresses,
  rangeCellCount,
} from './cell-address'
import {
  applyChartStateEdit,
  buildChartVisual,
  CHART_EDIT_TYPES,
  renameRefSheet,
  type ChartGridValue,
  type ChartStateEdit,
  type SheetVisual,
} from './chart-visual'
import { shiftFormulaRefs, shiftIndex, shiftSpecForOp, type ShiftSpec } from './formula-shift'
import { formulaReferencesSheet, renameSheetInFormula } from './formula-sheet-reference'
import { nextNumericSheetId, sheetNamesEqual } from './sheet-identity'
import { buildCataChartSeries } from './cata-chart-series'
import { parseCataChartType } from './cata-chart-types'
import type {
  CellChange,
  CellFormatState,
  CellState,
  ChangePlan,
  CommitReceipt,
  FormatChange,
  InheritedCellFormatState,
  SheetConditionalFormatState,
  SheetRename,
  StructuralChange,
  WorkbookAdapter,
  WorkbookSnapshot,
  WorksheetState,
} from './workbook.types'

export class WorkbookConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkbookConflictError'
  }
}

export interface AuditRecord {
  readonly transactionId: string
  readonly action: 'apply' | 'undo'
  readonly previousRevision: number
  readonly revision: number
  readonly changedCellCount: number
  readonly renamedSheetCount: number
  readonly structuralChangeCount: number
}

export class InMemoryWorkbookAdapter implements WorkbookAdapter {
  private snapshot: WorkbookSnapshot
  private readonly history: WorkbookSnapshot[] = []
  private readonly committedTransactions = new Set<string>()
  private readonly auditLog: AuditRecord[] = []

  constructor(snapshot: WorkbookSnapshot) {
    this.snapshot = structuredClone(snapshot)
  }

  getSnapshot(): WorkbookSnapshot {
    return structuredClone(this.snapshot)
  }

  getAuditLog(): readonly AuditRecord[] {
    return structuredClone(this.auditLog)
  }

  plan(input: unknown): ChangePlan {
    const batch = parseWorkbookCommandBatch(input)
    if (batch.baseRevision !== this.snapshot.revision) {
      throw new WorkbookConflictError('The workbook changed after the AI context was captured.')
    }
    if (this.committedTransactions.has(batch.transactionId)) {
      throw new WorkbookConflictError('This transaction was already committed.')
    }

    const working = structuredClone(this.snapshot)
    const cellChanges: CellChange[] = []
    const sheetRenames: SheetRename[] = []
    const structuralChanges: StructuralChange[] = []
    const formatChanges: FormatChange[] = []
    const warnings: string[] = []

    const readCell = (address: string, sheetId: string): CellState => {
      const sheet = this.snapshot.sheets.find((candidate) => candidate.id === sheetId)
      if (!sheet) throw new WorkbookConflictError(`Unknown sheet: ${sheetId}`)
      return sheet.cells[address] ?? { value: null }
    }

    for (const operation of expandToPrimitiveOps(batch.operations, readCell)) {
      if (isLayoutOp(operation)) {
        applyLayoutOp(working, operation)
        structuralChanges.push({ op: operation, label: layoutOpLabel(operation) })
        continue
      }
      if (operation.op === 'format_range') {
        findSheet(working, operation.sheetId)
        applyFormatRange(working, operation)
        formatChanges.push({
          sheetId: operation.sheetId,
          range: operation.range,
          format: operation.format,
          label: formatOpLabel(operation),
        })
        continue
      }
      if (isStructuralOp(operation)) {
        const refErrors = applyStructuralOp(working, operation)
        structuralChanges.push({ op: operation, label: structuralOpLabel(operation) })
        if (refErrors.length > 0) {
          warnings.push(
            `Formulas reference deleted targets and will break (#REF!): ${refErrors.join(', ')}`,
          )
        }
        continue
      }
      if (operation.op === 'rename_sheet') {
        const sheet = findSheet(working, operation.sheetId)
        if (
          working.sheets.some(
            (candidate) =>
              candidate.id !== sheet.id && sheetNamesEqual(candidate.name, operation.name),
          )
        ) {
          throw new WorkbookConflictError(`A sheet named "${operation.name}" already exists.`)
        }
        sheetRenames.push({ sheetId: sheet.id, before: sheet.name, after: operation.name })
        applySheetRename(working, sheet.id, operation.name)
        continue
      }

      const sheet = findSheet(working, operation.sheetId)
      const before = sheet.cells[operation.address] ?? { value: null }
      if (operation.op === 'set_cell' && operation.expectedValue !== undefined) {
        if (before.value !== operation.expectedValue) {
          throw new WorkbookConflictError(
            `${sheet.name}!${operation.address} no longer has the expected value.`,
          )
        }
      }
      if (operation.op === 'set_formula' && operation.expectedFormula !== undefined) {
        if (before.formula !== operation.expectedFormula) {
          throw new WorkbookConflictError(
            `${sheet.name}!${operation.address} no longer has the expected formula.`,
          )
        }
      }

      const after =
        operation.op === 'set_cell'
          ? { value: operation.value }
          : operation.op === 'set_formula'
            ? { value: null, formula: operation.formula }
            : { value: null }
      cellChanges.push({ sheetId: sheet.id, address: operation.address, before, after })
      replaceCell(working, sheet.id, operation.address, after)
    }

    return {
      transactionId: batch.transactionId,
      baseRevision: batch.baseRevision,
      cellChanges,
      sheetRenames,
      structuralChanges,
      formatChanges,
      warnings,
    }
  }

  apply(plan: ChangePlan): CommitReceipt {
    if (plan.baseRevision !== this.snapshot.revision) {
      throw new WorkbookConflictError('The workbook changed after preview.')
    }
    if (this.committedTransactions.has(plan.transactionId)) {
      throw new WorkbookConflictError('This transaction was already committed.')
    }

    const previous = structuredClone(this.snapshot)
    const next = structuredClone(this.snapshot)
    for (const rename of plan.sheetRenames) {
      applySheetRename(next, rename.sheetId, rename.after)
    }
    for (const change of plan.structuralChanges) {
      if (isLayoutOp(change.op)) applyLayoutOp(next, change.op)
      else applyStructuralOp(next, change.op)
    }
    for (const change of plan.cellChanges) {
      replaceCell(next, change.sheetId, change.address, change.after)
    }
    for (const change of plan.formatChanges) {
      applyFormatRange(next, {
        op: 'format_range',
        sheetId: change.sheetId,
        range: change.range,
        format: change.format,
      })
    }

    this.history.push(previous)
    this.snapshot = { ...next, revision: next.revision + 1 }
    this.committedTransactions.add(plan.transactionId)
    const receipt = {
      transactionId: plan.transactionId,
      previousRevision: previous.revision,
      revision: this.snapshot.revision,
    }
    this.auditLog.push({
      ...receipt,
      action: 'apply',
      changedCellCount: plan.cellChanges.length,
      renamedSheetCount: plan.sheetRenames.length,
      structuralChangeCount: plan.structuralChanges.length,
    })
    return receipt
  }

  findVisual(visualId: string): SheetVisual | null {
    for (const sheet of this.snapshot.sheets) {
      const visual = sheet.visuals?.find((candidate) => candidate.id === visualId)
      if (visual) return structuredClone(visual)
    }
    return null
  }

  /// Direct visual mutation for interactive edits (ribbon, drag, delete).
  /// Deliberately no history entry and no revision bump: these ride the
  /// editor's own undo stack via closures holding the previous state, and
  /// a pending AI preview's CAS base must not be invalidated by them.
  /// `next: null` removes; a missing id with a non-null `next` re-inserts
  /// (the undo of a removal). Returns the replaced visual.
  replaceVisual(visualId: string, next: SheetVisual | null): SheetVisual | null {
    for (const sheet of this.snapshot.sheets) {
      const visuals = sheet.visuals ?? []
      const index = visuals.findIndex((candidate) => candidate.id === visualId)
      if (index < 0) continue
      const previous = structuredClone(visuals[index]) ?? null
      replaceSheet(this.snapshot, {
        ...sheet,
        visuals:
          next === null
            ? visuals.filter((candidate) => candidate.id !== visualId)
            : visuals.map((candidate) =>
                candidate.id === visualId ? structuredClone(next) : candidate,
              ),
      })
      return previous
    }
    if (next !== null) {
      const sheet = this.snapshot.sheets.find((candidate) => candidate.id === next.sheetId)
      if (sheet) {
        replaceSheet(this.snapshot, {
          ...sheet,
          visuals: [...(sheet.visuals ?? []), structuredClone(next)],
        })
      }
    }
    return null
  }

  undo(): CommitReceipt {
    const previous = this.history.pop()
    if (!previous) {
      throw new WorkbookConflictError('There is no transaction to undo.')
    }
    const currentRevision = this.snapshot.revision
    this.snapshot = { ...structuredClone(previous), revision: currentRevision + 1 }
    const receipt = {
      transactionId: `undo-${currentRevision}`,
      previousRevision: currentRevision,
      revision: this.snapshot.revision,
    }
    this.auditLog.push({
      ...receipt,
      action: 'undo',
      changedCellCount: 0,
      renamedSheetCount: 0,
      structuralChangeCount: 0,
    })
    return receipt
  }
}

function applySheetRename(snapshot: WorkbookSnapshot, sheetId: string, newName: string): void {
  const oldName = findSheet(snapshot, sheetId).name
  for (const candidate of snapshot.sheets) {
    let cells: Record<string, CellState> | undefined
    for (const [address, cell] of Object.entries(candidate.cells)) {
      if (cell.formula === undefined) continue
      const formula = renameSheetInFormula(cell.formula, oldName, newName)
      if (formula === cell.formula) continue
      cells ??= { ...candidate.cells }
      cells[address] = { ...cell, formula }
    }
    let hyperlinks: Record<string, NonNullable<WorksheetState['hyperlinks']>[string]> | undefined
    for (const [address, link] of Object.entries(candidate.hyperlinks ?? {})) {
      if (!link.target.startsWith('#')) continue
      const location = renameSheetInFormula(link.target.slice(1), oldName, newName)
      if (location === link.target.slice(1)) continue
      hyperlinks ??= { ...candidate.hyperlinks }
      hyperlinks[address] = { ...link, target: `#${location}`, location }
    }
    let visuals: SheetVisual[] | undefined
    for (const [visualIndex, visual] of (candidate.visuals ?? []).entries()) {
      let series = visual.chart.series
      for (const [seriesIndex, item] of visual.chart.series.entries()) {
        const nameRef = item.nameRef === undefined ? undefined : renameRefSheet(item.nameRef, oldName, newName)
        const categoriesRef =
          item.categoriesRef === undefined
            ? undefined
            : renameRefSheet(item.categoriesRef, oldName, newName)
        const valuesRef =
          item.valuesRef === undefined
            ? undefined
            : renameRefSheet(item.valuesRef, oldName, newName)
        const bubbleSizeRef =
          item.bubbleSizeRef === undefined
            ? undefined
            : renameRefSheet(item.bubbleSizeRef, oldName, newName)
        if (
          nameRef === item.nameRef &&
          categoriesRef === item.categoriesRef &&
          valuesRef === item.valuesRef &&
          bubbleSizeRef === item.bubbleSizeRef
        )
          continue
        if (series === visual.chart.series) series = [...series]
        series[seriesIndex] = { ...item, nameRef, categoriesRef, valuesRef, bubbleSizeRef }
      }
      if (series === visual.chart.series) continue
      visuals ??= [...(candidate.visuals ?? [])]
      visuals[visualIndex] = { ...visual, chart: { ...visual.chart, series } }
    }
    if (cells !== undefined || hyperlinks !== undefined || visuals !== undefined) {
      replaceSheet(snapshot, {
        ...candidate,
        ...(cells === undefined ? {} : { cells }),
        ...(hyperlinks === undefined ? {} : { hyperlinks }),
        ...(visuals === undefined ? {} : { visuals }),
      })
    }
  }
  const renamed = findSheet(snapshot, sheetId)
  replaceSheet(snapshot, { ...renamed, name: newName })
}

/// Row/column shifts re-key cell addresses and rewrite A1 references in every
/// formula of the workbook (deleted targets become #REF!, ranges shrink).
/// Returns the cells whose formulas ended up with #REF!.
function applyStructuralOp(snapshot: WorkbookSnapshot, op: StructuralOperation): string[] {
  if (op.op === 'add_sheet') {
    if (snapshot.sheets.some((candidate) => sheetNamesEqual(candidate.name, op.name))) {
      throw new WorkbookConflictError(`A sheet named "${op.name}" already exists.`)
    }
    const sheets = snapshot.sheets as WorksheetState[]
    sheets.push({ id: nextNumericSheetId(sheets), name: op.name, cells: {} })
    return []
  }

  if (op.op === 'duplicate_sheet') {
    const source = findSheet(snapshot, op.sheetId)
    const sheets = snapshot.sheets as WorksheetState[]
    const requested = op.name?.trim()
    let name = requested ?? `${source.name}-副本`
    if (requested === undefined) {
      let serial = 2
      while (sheets.some((candidate) => sheetNamesEqual(candidate.name, name))) {
        name = `${source.name}-副本${serial}`
        serial += 1
      }
    } else if (sheets.some((candidate) => sheetNamesEqual(candidate.name, requested))) {
      throw new WorkbookConflictError(`A sheet named "${requested}" already exists.`)
    }
    const id = nextNumericSheetId(sheets)
    let nextConditionalFormatSerial = Math.max(
      0,
      ...snapshot.sheets.flatMap((sheet) =>
        (sheet.conditionalFormats ?? []).map((format) => Number(format.id.slice(3)) || 0),
      ),
    )
    const conditionalFormats = source.conditionalFormats?.map((format) => ({
      ...structuredClone(format),
      id: `cf-${++nextConditionalFormatSerial}`,
    }))
    const visuals = source.visuals?.map((sourceVisual) => {
      const visual = structuredClone(sourceVisual)
      return {
        ...visual,
        id: `${visual.id}:copy:${id}`,
        sheetId: id,
        chart: {
          ...visual.chart,
          series: visual.chart.series.map((series) => ({
            ...series,
            ...(series.nameRef === undefined ? {} : { nameRef: renameRefSheet(series.nameRef, source.name, name) }),
            ...(series.categoriesRef === undefined
              ? {}
              : { categoriesRef: renameRefSheet(series.categoriesRef, source.name, name) }),
            ...(series.valuesRef === undefined
              ? {}
              : { valuesRef: renameRefSheet(series.valuesRef, source.name, name) }),
            ...(series.bubbleSizeRef === undefined
              ? {}
              : { bubbleSizeRef: renameRefSheet(series.bubbleSizeRef, source.name, name) }),
          })),
          ...(visual.chart.cata === undefined
            ? {}
            : {
                cata: {
                  ...visual.chart.cata,
                  source:
                    visual.chart.cata.source.sheetId === source.id
                      ? { ...visual.chart.cata.source, sheetId: id }
                      : visual.chart.cata.source,
                },
              }),
        },
        persistence: undefined,
      }
    })
    sheets.push({
      ...structuredClone(source),
      id,
      name,
      hidden: false,
      ...(conditionalFormats === undefined ? {} : { conditionalFormats }),
      ...(visuals === undefined ? {} : { visuals }),
    })
    return []
  }

  if (op.op === 'set_sheet_hidden') {
    const sheet = findSheet(snapshot, op.sheetId)
    if (op.hidden && snapshot.sheets.filter((candidate) => !candidate.hidden).length === 1) {
      throw new WorkbookConflictError('The workbook needs at least one visible sheet.')
    }
    replaceSheet(snapshot, { ...sheet, hidden: op.hidden || undefined })
    return []
  }

  if (op.op === 'move_sheet') {
    const sheets = snapshot.sheets as WorksheetState[]
    const sourceIndex = sheets.findIndex((candidate) => candidate.id === op.sheetId)
    if (sourceIndex < 0) throw new WorkbookConflictError(`Unknown sheet: ${op.sheetId}`)
    const targetIndex = Math.min(op.position - 1, sheets.length - 1)
    const [sheet] = sheets.splice(sourceIndex, 1)
    sheets.splice(targetIndex, 0, sheet!)
    return []
  }

  if (op.op === 'delete_sheet') {
    const sheet = findSheet(snapshot, op.sheetId)
    if (snapshot.sheets.length === 1) {
      throw new WorkbookConflictError('The workbook needs at least one sheet.')
    }
    const sheets = snapshot.sheets as WorksheetState[]
    sheets.splice(
      sheets.findIndex((candidate) => candidate.id === op.sheetId),
      1,
    )
    // Formulas referencing the deleted sheet keep their text (Excel would
    // show #REF!); surface them so the plan can warn.
    const danglers: string[] = []
    for (const candidate of snapshot.sheets) {
      for (const [address, cell] of Object.entries(candidate.cells)) {
        if (cell.formula && formulaReferencesSheet(cell.formula, sheet.name)) {
          danglers.push(`${candidate.name}!${address}`)
        }
      }
    }
    return danglers
  }

  const sheet = findSheet(snapshot, op.sheetId)
  const spec = shiftSpecForOp(op)!
  const cells = shiftAddressedRecord(sheet.cells, op)
  const styles = sheet.styles ? shiftAddressedRecord(sheet.styles, op) : undefined
  const merges = sheet.merges
    ? sheet.merges
        .map((merge) => shiftRangeString(merge, spec))
        .filter((merge): merge is string => merge !== null)
    : undefined
  const rowHeights =
    sheet.rowHeights && spec.axis === 'row'
      ? shiftNumericKeyRecord(
          sheet.rowHeights,
          spec,
          (key) => Number(key) - 1,
          (index) => String(index + 1),
        )
      : sheet.rowHeights
  const colWidths =
    sheet.colWidths && spec.axis === 'column'
      ? shiftNumericKeyRecord(sheet.colWidths, spec, columnIndex, columnLabel)
      : sheet.colWidths
  const hiddenRows =
    sheet.hiddenRows && spec.axis === 'row'
      ? shiftNumericKeyRecord(
          sheet.hiddenRows,
          spec,
          (key) => Number(key) - 1,
          (index) => String(index + 1),
        )
      : sheet.hiddenRows
  const hiddenColumns =
    sheet.hiddenColumns && spec.axis === 'column'
      ? shiftNumericKeyRecord(sheet.hiddenColumns, spec, columnIndex, columnLabel)
      : sheet.hiddenColumns
  const formatInheritance = shiftFormatInheritance(sheet.formatInheritance, spec)
  const conditionalFormats = shiftConditionalFormats(sheet.conditionalFormats, spec)
  const shiftedSheet: WorksheetState = {
    ...sheet,
    cells,
    styles,
    merges,
    rowHeights,
    colWidths,
    hiddenRows,
    hiddenColumns,
    formatInheritance,
    conditionalFormats,
  }
  const visuals = transformChartVisualsForStructuralOp(shiftedSheet, op, spec)
  replaceSheet(snapshot, {
    ...shiftedSheet,
    ...(visuals === undefined ? {} : { visuals }),
  })

  const refErrors: string[] = []
  for (const candidate of snapshot.sheets) {
    let nextCells: Record<string, CellState> | null = null
    for (const [address, cell] of Object.entries(candidate.cells)) {
      if (!cell.formula) continue
      const result = shiftFormulaRefs(cell.formula, op, candidate.id === op.sheetId, sheet.name)
      if (!result.changed) continue
      nextCells ??= { ...candidate.cells }
      nextCells[address] = { ...cell, formula: result.formula }
      if (result.hasRefError) refErrors.push(`${candidate.name}!${address}`)
    }
    if (nextCells) replaceSheet(snapshot, { ...candidate, cells: nextCells })
  }
  return refErrors
}

function shiftConditionalFormats(
  formats: readonly SheetConditionalFormatState[] | undefined,
  spec: ShiftSpec,
): readonly SheetConditionalFormatState[] | undefined {
  if (formats === undefined) return undefined
  const shifted = formats.flatMap((format) => {
    const ranges = format.ranges.flatMap((range) => {
      const next = shiftChartBounds(range, spec)
      return next === null ? [] : [next]
    })
    return ranges.length === 0 ? [] : [{ ...format, ranges }]
  })
  return shifted.length === 0 ? undefined : shifted
}

function transformChartVisualsForStructuralOp(
  sheet: WorksheetState,
  op: Extract<
    StructuralOperation,
    { op: 'insert_rows' | 'delete_rows' | 'insert_cols' | 'delete_cols' }
  >,
  spec: ShiftSpec,
): SheetVisual[] | undefined {
  if ((sheet.visuals?.length ?? 0) === 0) return sheet.visuals as SheetVisual[] | undefined
  return sheet.visuals!.map((visual) => {
    const state = visual.chart.cata
    if (state === undefined || state.source.sheetId !== sheet.id) {
      throw new WorkbookConflictError(
        `Chart ${visual.drawingId ?? visual.id} has no transformable source metadata.`,
      )
    }
    if (visual.anchor.kind === 'absolute') {
      throw new WorkbookConflictError(
        `Chart ${visual.drawingId ?? visual.id} has an absolute anchor that cannot be shifted.`,
      )
    }
    const dataRange = shiftChartBounds(state.source.dataRange, spec)
    if (dataRange === null) {
      throw new WorkbookConflictError(
        `The structural edit deletes the complete source of chart ${visual.drawingId ?? visual.id}.`,
      )
    }
    const anchor = shiftChartAnchor(visual.anchor, spec)
    const built = buildCataChartSeries(sheet, dataRange, parseCataChartType(state.type), {
      firstRowAsHeader: state.source.firstRowAsHeader,
      firstColumnAsCategory: state.source.firstColumnAsCategory,
      useColumnAsSeries: state.source.useColumnAsSeries,
    })
    return {
      ...visual,
      anchor,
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
            dataRange,
            firstRowAsHeader: built.firstRowAsHeader,
            firstColumnAsCategory: built.firstColumnAsCategory,
            useColumnAsSeries: built.useColumnAsSeries,
          },
        },
      },
    }
  })
}

function shiftChartBounds(
  bounds: {
    readonly startRow: number
    readonly endRow: number
    readonly startColumn: number
    readonly endColumn: number
  },
  spec: ShiftSpec,
): {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
} | null {
  const startValue = spec.axis === 'row' ? bounds.startRow : bounds.startColumn
  const endValue = spec.axis === 'row' ? bounds.endRow : bounds.endColumn
  let start = shiftIndex(startValue, spec)
  let end = shiftIndex(endValue, spec)
  if (start === null && end === null) return null
  if (start === null) start = spec.start
  if (end === null) end = spec.start - 1
  if (end < start) return null
  return spec.axis === 'row'
    ? { ...bounds, startRow: start, endRow: end }
    : { ...bounds, startColumn: start, endColumn: end }
}

function shiftChartAnchor(anchor: SheetVisual['anchor'], spec: ShiftSpec): SheetVisual['anchor'] {
  const point = (index: number): number => shiftIndex(index, spec) ?? spec.start
  if (anchor.kind === 'oneCell') {
    const fromRow = spec.axis === 'row' ? point(anchor.fromRow) : anchor.fromRow
    const fromColumn = spec.axis === 'column' ? point(anchor.fromColumn) : anchor.fromColumn
    return {
      ...anchor,
      fromRow,
      fromColumn,
      toRow: fromRow,
      toColumn: fromColumn,
    }
  }
  const bounds = shiftChartBounds(
    {
      startRow: anchor.fromRow,
      endRow: anchor.toRow,
      startColumn: anchor.fromColumn,
      endColumn: anchor.toColumn,
    },
    spec,
  )
  if (bounds === null) {
    const fromRow = spec.axis === 'row' ? spec.start : anchor.fromRow
    const fromColumn = spec.axis === 'column' ? spec.start : anchor.fromColumn
    return {
      ...anchor,
      fromRow,
      fromColumn,
      toRow: fromRow,
      toColumn: fromColumn,
    }
  }
  return {
    ...anchor,
    fromRow: bounds.startRow,
    fromColumn: bounds.startColumn,
    toRow: bounds.endRow,
    toColumn: bounds.endColumn,
  }
}

/** re-keys an address→value record for a row/column insert or delete */
function shiftAddressedRecord<T>(
  record: Readonly<Record<string, T>>,
  op: Extract<
    StructuralOperation,
    { op: 'insert_rows' | 'delete_rows' | 'insert_cols' | 'delete_cols' }
  >,
): Record<string, T> {
  const next: Record<string, T> = {}
  for (const [address, value] of Object.entries(record)) {
    const { row, column } = parseAddress(address)
    let nextRow = row
    let nextColumn = column
    if (op.op === 'insert_rows') {
      if (row >= op.row - 1) nextRow = row + op.count
    } else if (op.op === 'delete_rows') {
      if (row >= op.row - 1 && row < op.row - 1 + op.count) continue
      if (row >= op.row - 1 + op.count) nextRow = row - op.count
    } else if (op.op === 'insert_cols') {
      const pivot = columnIndex(op.column)
      if (column >= pivot) nextColumn = column + op.count
    } else {
      const pivot = columnIndex(op.column)
      if (column >= pivot && column < pivot + op.count) continue
      if (column >= pivot + op.count) nextColumn = column - op.count
    }
    next[formatAddress(nextRow, nextColumn)] = value
  }
  return next
}

/** shifts a range string ("B2:D4") for a row/column insert or delete;
 * null when the whole range fell inside a deleted region */
function shiftRangeString(range: string, spec: ShiftSpec): string | null {
  const bounds = parseRange(range)
  const startValue = spec.axis === 'row' ? bounds.startRow : bounds.startColumn
  const endValue = spec.axis === 'row' ? bounds.endRow : bounds.endColumn
  let start = shiftIndex(startValue, spec)
  let end = shiftIndex(endValue, spec)
  if (start === null && end === null) return null
  if (start === null) start = spec.start
  if (end === null) end = spec.start - 1
  if (end < start) return null
  const first =
    spec.axis === 'row'
      ? { row: start, column: bounds.startColumn }
      : { row: bounds.startRow, column: start }
  const second =
    spec.axis === 'row'
      ? { row: end, column: bounds.endColumn }
      : { row: bounds.endRow, column: end }
  if (first.row === second.row && first.column === second.column) return null
  return `${formatAddress(first.row, first.column)}:${formatAddress(second.row, second.column)}`
}

/** shifts records keyed by row number / column label (heights, widths) */
function shiftNumericKeyRecord<T>(
  record: Readonly<Record<string, T>>,
  spec: ShiftSpec,
  toIndex: (key: string) => number,
  toKey: (index: number) => string,
): Record<string, T> {
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    const shifted = shiftIndex(toIndex(key), spec)
    if (shifted !== null) next[toKey(shifted)] = value
  }
  return next
}

function shiftFormatInheritance(
  inheritance: WorksheetState['formatInheritance'],
  spec: ShiftSpec,
): WorksheetState['formatInheritance'] {
  if (inheritance === undefined) return undefined
  const rows =
    inheritance.rows !== undefined && spec.axis === 'row'
      ? shiftNumericKeyRecord(inheritance.rows, spec, Number, String)
      : inheritance.rows
  const columns =
    inheritance.columns !== undefined && spec.axis === 'column'
      ? shiftInheritedColumns(inheritance.columns, spec)
      : inheritance.columns
  const shifted = {
    ...(rows !== undefined && Object.keys(rows).length > 0 ? { rows } : {}),
    ...(columns !== undefined && columns.length > 0 ? { columns } : {}),
  }
  return shifted.rows === undefined && shifted.columns === undefined ? undefined : shifted
}

function shiftInheritedColumns(
  columns: NonNullable<WorksheetState['formatInheritance']>['columns'],
  spec: ShiftSpec,
): readonly (InheritedCellFormatState & {
  readonly startColumn: number
  readonly endColumn: number
})[] {
  const result: Array<
    InheritedCellFormatState & { readonly startColumn: number; readonly endColumn: number }
  > = []
  for (const column of columns ?? []) {
    let startColumn = shiftIndex(column.startColumn, spec)
    let endColumn = shiftIndex(column.endColumn, spec)
    if (startColumn === null && endColumn === null) continue
    if (startColumn === null) startColumn = spec.start
    if (endColumn === null) endColumn = spec.start - 1
    if (endColumn < startColumn) continue
    result.push({ ...column, startColumn, endColumn })
  }
  return result
}

function rangesIntersect(a: string, b: string): boolean {
  const boundsA = parseRange(a)
  const boundsB = parseRange(b)
  return (
    boundsA.startRow <= boundsB.endRow &&
    boundsB.startRow <= boundsA.endRow &&
    boundsA.startColumn <= boundsB.endColumn &&
    boundsB.startColumn <= boundsA.endColumn
  )
}

function applyLayoutOp(snapshot: WorkbookSnapshot, op: LayoutOperation): void {
  if (op.op === 'edit_chart') {
    // Demo charts have no chart part; the visual id doubles as chartPath.
    let sheet: WorksheetState | undefined
    let visual: SheetVisual | undefined
    for (const candidate of snapshot.sheets) {
      const found = candidate.visuals?.find((entry) => entry.id === op.chartPath)
      if (found) {
        sheet = candidate
        visual = found
        break
      }
    }
    if (!sheet || !visual) {
      throw new WorkbookConflictError(
        `Unknown chart: ${op.chartPath} (demo charts are addressed by their visual id).`,
      )
    }
    const chartVisual = visual
    if (
      op.axisTitles !== undefined &&
      chartVisual.chart.chartTypes.some((type) => /pie|doughnut/i.test(type))
    ) {
      throw new WorkbookConflictError(
        'Pie/doughnut charts have no axes — axisTitles does not apply.',
      )
    }
    if (op.grouping !== undefined) {
      const targetTypes =
        op.chartType !== undefined
          ? (CHART_EDIT_TYPES[op.chartType]?.chartTypes ?? [])
          : chartVisual.chart.chartTypes
      if (!targetTypes.some((type) => /^(barChart|lineChart|areaChart)$/.test(type))) {
        throw new WorkbookConflictError('Only bar, line, and area charts support grouping.')
      }
    }
    const series = (op.seriesData ?? []).map((entry) => {
      if (entry.index >= chartVisual.chart.series.length) {
        throw new WorkbookConflictError(
          `Chart ${op.chartPath} has no series #${entry.index} (it has ${chartVisual.chart.series.length}).`,
        )
      }
      const sourceSheet =
        entry.sheetId === undefined
          ? findSheet(snapshot, chartVisual.sheetId)
          : findSheet(snapshot, entry.sheetId)
      const vector = (range: string): ChartGridValue[] => gridFromRange(sourceSheet, range).flat()
      return {
        index: entry.index,
        ...(entry.name === undefined ? {} : { name: entry.name }),
        ...(entry.valuesRange === undefined
          ? {}
          : {
              values: vector(entry.valuesRange).map((value) => {
                const numeric =
                  typeof value === 'number' ? value : Number(String(value ?? '').trim())
                return Number.isFinite(numeric) ? numeric : 0
              }),
            }),
        ...(entry.categoriesRange === undefined
          ? {}
          : { categories: vector(entry.categoriesRange).map((value) => String(value ?? '')) }),
      }
    })
    const edit: ChartStateEdit = {
      ...(op.title === undefined ? {} : { title: op.title }),
      ...(op.chartType === undefined ? {} : { chartType: op.chartType }),
      ...(op.seriesColors === undefined ? {} : { seriesColors: op.seriesColors }),
      ...(op.legend === undefined ? {} : { legend: op.legend }),
      ...(op.dataLabels === undefined ? {} : { dataLabels: op.dataLabels }),
      ...(op.grouping === undefined ? {} : { grouping: op.grouping }),
      ...(op.axisTitles === undefined ? {} : { axisTitles: op.axisTitles }),
      ...(series.length > 0 ? { series } : {}),
    }
    const chart = applyChartStateEdit(chartVisual.chart, edit)
    replaceSheet(snapshot, {
      ...sheet,
      visuals: (sheet.visuals ?? []).map((entry) =>
        entry.id === chartVisual.id ? { ...entry, chart } : entry,
      ),
    })
    return
  }
  if (op.op === 'add_chart') {
    const sheet = findSheet(snapshot, op.sheetId)
    if (rangeCellCount(parseRange(op.dataRange)) > 2000) {
      throw new WorkbookConflictError('add_chart dataRange covers more than 2000 cells.')
    }
    try {
      const visual = buildChartVisual({
        id: `demo-chart-${op.sheetId}-${(sheet.visuals?.length ?? 0) + 1}`,
        sheetId: sheet.id,
        sheetName: sheet.name,
        chartType: op.chartType,
        dataRange: op.dataRange,
        title: op.title,
        anchorCell: op.anchorCell,
        values: gridFromRange(sheet, op.dataRange),
      })
      replaceSheet(snapshot, { ...sheet, visuals: [...(sheet.visuals ?? []), visual] })
    } catch (error: unknown) {
      throw new WorkbookConflictError(error instanceof Error ? error.message : String(error))
    }
    return
  }
  if (op.op === 'delete_visual') {
    const sheet = snapshot.sheets.find((candidate) =>
      candidate.visuals?.some((visual) => visual.id === op.visualId),
    )
    if (!sheet) {
      throw new WorkbookConflictError(
        `Unknown visual: ${op.visualId} (demo charts are addressed by their visual id).`,
      )
    }
    replaceSheet(snapshot, {
      ...sheet,
      visuals: (sheet.visuals ?? []).filter((visual) => visual.id !== op.visualId),
    })
    return
  }
  if (
    op.op !== 'merge_cells' &&
    op.op !== 'unmerge_cells' &&
    op.op !== 'set_row_height' &&
    op.op !== 'set_col_width' &&
    op.op !== 'set_rows_hidden' &&
    op.op !== 'set_cols_hidden'
  ) {
    // Shapes, images, links, filters, CF/DV, protection, and defined names
    // save into a real file; the demo snapshot has nowhere to keep them.
    throw new WorkbookConflictError(
      `${op.op} needs an imported xlsx file — the demo workbook does not support it.`,
    )
  }
  const sheet = findSheet(snapshot, op.sheetId)
  if (op.op === 'merge_cells') {
    if (rangeCellCount(parseRange(op.range)) < 2) {
      throw new WorkbookConflictError('merge_cells needs a range of at least two cells.')
    }
    const merges = sheet.merges ?? []
    if (merges.includes(op.range)) return
    const clash = merges.find((existing) => rangesIntersect(existing, op.range))
    if (clash) {
      throw new WorkbookConflictError(`${op.range} overlaps the existing merged range ${clash}.`)
    }
    replaceSheet(snapshot, { ...sheet, merges: [...merges, op.range] })
    return
  }
  if (op.op === 'unmerge_cells') {
    const merges = (sheet.merges ?? []).filter((existing) => !rangesIntersect(existing, op.range))
    replaceSheet(snapshot, { ...sheet, merges: merges.length > 0 ? merges : undefined })
    return
  }
  if (op.op === 'set_row_height') {
    const rowHeights: Record<string, number> = { ...sheet.rowHeights }
    for (let offset = 0; offset < op.count; offset += 1) {
      rowHeights[String(op.row + offset)] = op.heightPoints
    }
    replaceSheet(snapshot, { ...sheet, rowHeights })
    return
  }
  if (op.op === 'set_rows_hidden') {
    const hiddenRows: Record<string, boolean> = { ...sheet.hiddenRows }
    for (let offset = 0; offset < op.count; offset += 1) {
      const key = String(op.row + offset)
      if (op.hidden) hiddenRows[key] = true
      else delete hiddenRows[key]
    }
    replaceSheet(snapshot, {
      ...sheet,
      hiddenRows: Object.keys(hiddenRows).length > 0 ? hiddenRows : undefined,
    })
    return
  }
  if (op.op === 'set_cols_hidden') {
    const hiddenColumns: Record<string, boolean> = { ...sheet.hiddenColumns }
    const first = columnIndex(op.column)
    for (let offset = 0; offset < op.count; offset += 1) {
      const key = columnLabel(first + offset)
      if (op.hidden) hiddenColumns[key] = true
      else delete hiddenColumns[key]
    }
    replaceSheet(snapshot, {
      ...sheet,
      hiddenColumns: Object.keys(hiddenColumns).length > 0 ? hiddenColumns : undefined,
    })
    return
  }
  const colWidths: Record<string, number> = { ...sheet.colWidths }
  const first = columnIndex(op.column)
  for (let offset = 0; offset < op.count; offset += 1) {
    colWidths[columnLabel(first + offset)] = op.widthPx
  }
  replaceSheet(snapshot, { ...sheet, colWidths })
}

/// Merges a format patch into every cell of the range: null clears a
/// property, undefined leaves it alone; empty results drop the entry.
function applyFormatRange(snapshot: WorkbookSnapshot, op: FormatRangeOperation): void {
  const sheet = findSheet(snapshot, op.sheetId)
  const styles: Record<string, CellFormatState> = { ...sheet.styles }
  for (const address of rangeAddresses(parseRange(op.range))) {
    const merged = mergeFormat(styles[address], op.format)
    if (merged) styles[address] = merged
    else delete styles[address]
  }
  replaceSheet(snapshot, {
    ...sheet,
    styles: Object.keys(styles).length > 0 ? styles : undefined,
  })
}

function mergeFormat(
  existing: CellFormatState | undefined,
  patch: CellFormatPatch,
): CellFormatState | null {
  const merged: Record<string, unknown> = { ...existing }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (value === null) delete merged[key]
    else merged[key] = value
  }
  return Object.keys(merged).length > 0 ? (merged as CellFormatState) : null
}

/// Cell values over a range as a row-major grid. Formula cells surface their
/// stored value, which the demo snapshot keeps as null (never computed) — a
/// chart over formula results is rejected by the numeric-column check.
function gridFromRange(sheet: WorksheetState, range: string): ChartGridValue[][] {
  const bounds = parseRange(range)
  const grid: ChartGridValue[][] = []
  for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
    const line: ChartGridValue[] = []
    for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
      line.push(sheet.cells[formatAddress(row, column)]?.value ?? null)
    }
    grid.push(line)
  }
  return grid
}

function findSheet(snapshot: WorkbookSnapshot, sheetId: string): WorksheetState {
  const sheet = snapshot.sheets.find((candidate) => candidate.id === sheetId)
  if (!sheet) {
    throw new WorkbookConflictError(`Unknown sheet: ${sheetId}`)
  }
  return sheet
}

function replaceSheet(snapshot: WorkbookSnapshot, replacement: WorksheetState): void {
  const sheets = snapshot.sheets as WorksheetState[]
  const index = sheets.findIndex((sheet) => sheet.id === replacement.id)
  sheets[index] = replacement
}

function replaceCell(
  snapshot: WorkbookSnapshot,
  sheetId: string,
  address: string,
  cell: CellState,
): void {
  const sheet = findSheet(snapshot, sheetId)
  replaceSheet(snapshot, { ...sheet, cells: { ...sheet.cells, [address]: cell } })
}
