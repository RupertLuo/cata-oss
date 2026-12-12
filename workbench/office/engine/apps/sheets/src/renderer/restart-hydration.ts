import { FORMULA_MODE_MAX_CELLS } from './app-constants'
import { createEditJournal, journalSize, type EditJournal } from './edit-journal'
import { applyRendererSessionRestart } from './session-restart'
import type { LazyWorkbookState } from './univer-state'
import type { WorkbookFile } from '../shared/desktop-api'

const pendingRestartRefs = new WeakSet<object>()

export function createRestartLazyState(
  file: WorkbookFile,
  editJournal: EditJournal,
  generation: number,
): LazyWorkbookState {
  const state: LazyWorkbookState = {
    pendingReload: false,
    restartState: 'restarting',
    file,
    generation,
    loadedRanges: new Map(),
    loadingKeys: new Map(),
    retryTimers: new Map(),
    appliedMerges: new Map(),
    appliedRowKeys: new Map(),
    appliedCfSheets: new Set(),
    appliedFilterSheets: new Set(),
    appliedDvSheets: new Set(),
    sheetProtections: new Map(),
    uninstalledDefinedNames: new Set(),
    hyperlinkTargets: new Map(),
    frozenStripKeys: new Map(),
    filterOrigins: new Map(),
    restartFilterStates: new Map(),
    finalizedRestartFilterSheets: new Set(),
    showFormulaSheets: new Set(
      file.sheets.filter((sheet) => sheet.showFormulas).map((sheet) => sheet.id),
    ),
    formulaMode:
      !file.readOnly && file.sheets.reduce((sum, sheet) => sum + sheet.rowCount * sheet.columnCount, 0) <=
      FORMULA_MODE_MAX_CELLS,
    editJournal,
    flags: { preloadComplete: false },
    closure: { status: 'idle', pinned: new Map() },
    formulaText: new Map(),
    pivotDefinitions: new Map(),
    outline: new Map(),
    recalc: {
      timer: null,
      generation: 0,
      failures: 0,
      formulaCells: new Map(),
      overlay: new Map(),
    },
  }
  for (const sheet of file.sheets) {
    for (const columnWidth of sheet.columnWidths) {
      if (columnWidth.outlineLevel === undefined && !columnWidth.collapsed) continue
      let outline = state.outline.get(sheet.id)
      if (!outline) {
        outline = { rows: new Map(), cols: new Map() }
        state.outline.set(sheet.id, outline)
      }
      const endColumn = Math.min(columnWidth.endColumn, sheet.columnCount - 1)
      for (let column = columnWidth.startColumn; column <= endColumn; column += 1) {
        outline.cols.set(column, {
          level: columnWidth.outlineLevel ?? 0,
          collapsed: columnWidth.collapsed ?? false,
        })
      }
    }
  }
  for (const [sheetId, pageSetup] of editJournal.pageSetup) {
    if (pageSetup.showFormulas === true) state.showFormulaSheets.add(sheetId)
    else if (pageSetup.showFormulas === false) state.showFormulaSheets.delete(sheetId)
  }
  for (const [sheetId, operations] of editJournal.structuralOps) {
    for (const operation of operations) {
      if (operation.kind !== 'set-rows-outline' && operation.kind !== 'set-cols-outline') continue
      let outline = state.outline.get(sheetId)
      if (!outline) {
        outline = { rows: new Map(), cols: new Map() }
        state.outline.set(sheetId, outline)
      }
      const axis = operation.kind === 'set-rows-outline' ? outline.rows : outline.cols
      for (let index = operation.start; index <= operation.end; index += 1) {
        axis.set(index, {
          level: operation.level,
          collapsed: operation.collapsed ?? axis.get(index)?.collapsed ?? false,
        })
      }
    }
  }
  return state
}

export async function restartAppWorkbookSession<TPreviousSnapshot, TFreshSnapshot>(input: {
  readonly stateRef: { current: LazyWorkbookState | null }
  readonly payload: { readonly previousSessionId: string; readonly file: WorkbookFile }
  readonly seen: Set<string>
  readonly captureVisibleWorkbook: () => TPreviousSnapshot
  readonly createFreshWorkbookSnapshot: (file: WorkbookFile, journal: EditJournal) => TFreshSnapshot
  readonly installVisibleWorkbook: (snapshot: TPreviousSnapshot | TFreshSnapshot) => void
  readonly afterFreshInstall?: (state: LazyWorkbookState, snapshot: TFreshSnapshot) => void
  readonly setEditable: (editable: boolean) => void
  readonly setWorkbookFile: (file: WorkbookFile) => void
  readonly setPendingEdits: (count: number) => void
  readonly setRevision: (updater: (value: number) => number) => void
}): Promise<{ readonly status: 'installed' | 'ignored' | 'failed' }> {
  const previous = input.stateRef.current
  if (!previous) return { status: 'ignored' }
  if (pendingRestartRefs.has(input.stateRef)) return { status: 'ignored' }
  pendingRestartRefs.add(input.stateRef)
  let result
  try {
    result = await applyRendererSessionRestart({
      state: previous,
      payload: { ...input.payload, file: { ...input.payload.file, readOnly: previous.file.readOnly || input.payload.file.readOnly } },
      seen: input.seen,
      setEditable: input.setEditable,
      hydrate: async (file, journal) => {
        const previousSnapshot = input.captureVisibleWorkbook()
        const replayJournal = previous.pendingReload ? createEditJournal() : journal
        const freshSnapshot = input.createFreshWorkbookSnapshot(file, replayJournal)
        const stagedState = createRestartLazyState(file, replayJournal, previous.generation + 1)
        let installStarted = false
        return {
          state: stagedState,
          commit: () => {
            if (input.stateRef.current !== previous) {
              throw new Error('The workbook changed while restart hydration was staged.')
            }
            installStarted = true
            input.installVisibleWorkbook(freshSnapshot)
            input.afterFreshInstall?.(stagedState, freshSnapshot)
            clearRestartCaches(previous)
          },
          rollback: () => {
            clearRestartCaches(stagedState)
            if (installStarted) input.installVisibleWorkbook(previousSnapshot)
          },
        }
      },
    })
  } finally {
    pendingRestartRefs.delete(input.stateRef)
  }
  if (result.status === 'ignored') return { status: 'ignored' }
  input.stateRef.current = result.state
  if (result.status === 'installed') {
    input.setWorkbookFile(result.state.file)
  }
  input.setPendingEdits(journalSize(result.state.editJournal))
  input.setRevision((value) => value + 1)
  return { status: result.status }
}

function clearRestartCaches(state: LazyWorkbookState): void {
  for (const timer of state.retryTimers.values()) clearTimeout(timer)
  state.retryTimers.clear()
  state.loadingKeys.clear()
  state.loadedRanges.clear()
  if (state.recalc.timer) clearTimeout(state.recalc.timer)
  state.recalc.timer = null
}
