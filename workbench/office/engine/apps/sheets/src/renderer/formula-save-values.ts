import { CellValueType } from '@univerjs/core'
import { MAX_SAVE_FORMULA_VALUES, type WorkbookSaveRequest } from '../shared/desktop-api'
import { isSheetRemoved, journalSize } from './edit-journal'
import { t } from './i18n/locale'
import type { LazyWorkbookState, UniverRuntime } from './univer-state'

/** Capture calculated values separately from edits so formulas remain formulas. */
export async function collectFormulaSaveValues(
  runtime: UniverRuntime | null,
  state: LazyWorkbookState,
): Promise<WorkbookSaveRequest['formulaValues']> {
  if (journalSize(state.editJournal) === 0) return []
  const live = state.formulaMode || state.closure?.status === 'active'
  const values = new Map<string, WorkbookSaveRequest['formulaValues'][number]>()
  const add = (cell: WorkbookSaveRequest['formulaValues'][number]) => {
    values.set(`${cell.sheetId}:${cell.row}:${cell.column}`, cell)
    if (values.size > MAX_SAVE_FORMULA_VALUES) throw new Error(t('appSaveFailed'))
  }

  if (live) {
    if (!runtime || (state.formulaMode && !state.flags.preloadComplete)) {
      throw new Error(t('appSheetStillIndexing'))
    }
    // Wait for the latest debounced calculation AND its grid application. This
    // existing engine API also resolves when there is no pending calculation.
    await runtime.univerAPI.getFormula().onCalculationResultApplied(10_000)
    const workbook = runtime.univerAPI.getActiveWorkbook()
    if (!workbook) throw new Error(t('appSaveFailed'))
    for (const worksheet of workbook.getSheets()) {
      const sheetId = worksheet.getSheetId()
      if (isSheetRemoved(state.editJournal, sheetId)) continue
      // The sparse raw matrix includes inactive sheets and off-viewport cells.
      // View values may be formatted strings ("90%") or displayed formulas.
      worksheet.getSheet().getCellMatrix().forValue((row, column, cell) => {
        if (!cell?.f && !cell?.si) return
        const raw = cell.v
        const value = cell.t === CellValueType.BOOLEAN && raw != null
          ? Boolean(raw)
          : raw ?? null
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new Error(t('appSaveFailed'))
        }
        add({ sheetId, row, column, value })
      })
    }
  } else {
    // Streaming fallback already owns these calculated values. Do not read the
    // partial grid as a complete workbook or turn its literals into formulas.
    for (const [sheetId, cells] of state.recalc?.overlay ?? []) {
      if (isSheetRemoved(state.editJournal, sheetId)) continue
      for (const [key, cell] of cells) {
        if (cell.v === undefined) continue
        const [row, column] = key.split(':').map(Number)
        if (row === undefined || column === undefined) continue
        add({ sheetId, row, column, value: cell.v })
      }
    }
  }
  return [...values.values()]
}
