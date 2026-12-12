/**
 * The ⌘S save flow: serializes the edit journal and Univer-owned states
 * (filters, CF, DV, notes, defined names) into one saveWorkbookEdits call,
 * with the two-phase split when structural changes entangle additions.
 * Extracted from App.tsx; the App component passes a SaveContext built fresh
 * per call so refs and state never go stale.
 */
import type {
  WorkbookFile,
  WorkbookFilterState,
  WorkbookSaveRequest,
  WorkbookSaveResult,
} from '../shared/desktop-api'
import {
  isSheetRemoved,
  toSaveChartEdits,
  toSaveEdits,
  toSaveHyperlinkEdits,
  toSavePageSetupStates,
  toSavePivotAdds,
  toSaveSheetOps,
  toSaveSparklineAdds,
  toSaveStructuralOps,
  toSaveTableAdds,
  toSaveVisualAdds,
  toSaveVisualEdits,
} from './edit-journal'
import { t } from './i18n/locale'
import { showToast } from './toast-bus'
import {
  collectCfStates,
  collectDefinedNamesState,
  collectDvStates,
  collectFilterStates,
  collectNoteStates,
} from './univer-sync'
import type { LazyWorkbookState, UniverRuntime } from './univer-state'
import type { SplitSaveReplay } from './split-save-replay'
import { collectFormulaSaveValues } from './formula-save-values'
import type { WorkbookOpenOptions } from './workbook-save-view'

/** The App refs/state the save flow needs; built fresh per call. */
export interface SaveContext {
  univerRef: { readonly current: UniverRuntime | null }
  lazyWorkbookRef: { readonly current: LazyWorkbookState | null }
  setMessage: (message: string) => void
  setPendingReload: (state: LazyWorkbookState, pending: boolean) => void
  openLazyWorkbook: (opened: WorkbookFile, replay?: SplitSaveReplay, options?: WorkbookOpenOptions) => LazyWorkbookState
  /**
   * Workbench supplies a local byte-serialization adapter whose final write
   * is owned by the outer editor host. Standalone keeps the disk-save IPC.
   */
  saveWorkbookEdits?: (request: WorkbookSaveRequest) => Promise<WorkbookSaveResult>
}

/**
 * mode 'recovery': assemble the very same payload but hand it to the
 * crash-recovery writer instead of the save pipeline — no dialogs, no status
 * messages, no session swap, the opened file untouched.
 */
export async function handleSave(
  ctx: SaveContext,
  mode: 'save' | 'save-as' | 'recovery',
  quiet = false,
): Promise<void> {
  const state = ctx.lazyWorkbookRef.current
  if (!state) {
    if (mode !== 'recovery') ctx.setMessage(t('appDemoNoSave'))
    return
  }
  if (state.file.readOnly) {
    if (mode !== 'recovery') ctx.setMessage('来源快照为只读，不能保存修改。')
    return
  }
  if (state.restartState === 'restarting') return
  if (state.restartState === 'failed') {
    if (mode !== 'recovery') {
      await window.desktopApi.retryWorkbookSession(state.file.sessionId).catch(() => undefined)
    }
    return
  }
  if (mode === 'recovery' && state.pendingReload) return
  let formulaValues: WorkbookSaveRequest['formulaValues']
  try {
    formulaValues = await collectFormulaSaveValues(ctx.univerRef.current, state)
  } catch (error: unknown) {
    if (mode !== 'recovery') {
      const failed = error instanceof Error ? error.message : t('appSaveFailed')
      ctx.setMessage(failed)
      if (!quiet) showToast(failed, 'error')
    }
    return
  }
  // The calculation wait may outlive a session switch. Snapshot the journal
  // only after it settles, alongside the formula results for those edits.
  if (ctx.lazyWorkbookRef.current !== state) return
  const edits = toSaveEdits(state.editJournal)
  const structuralOps = toSaveStructuralOps(state.editJournal)
  const chartEdits = toSaveChartEdits(state.editJournal)
  const visualEdits = toSaveVisualEdits(state.editJournal)
  const visualAdditions = toSaveVisualAdds(state.editJournal)
  const tableAdditions = toSaveTableAdds(state.editJournal)
  const pivotAdditions = toSavePivotAdds(state.editJournal)
  const sheetOps = toSaveSheetOps(state.editJournal)
  const hyperlinkEdits = toSaveHyperlinkEdits(state.editJournal)
  let filterStates: WorkbookFilterState[]
  try {
    filterStates = collectFilterStates(ctx.univerRef.current, state)
  } catch (error: unknown) {
    const failed = error instanceof Error ? error.message : t('appFilterSnapshotFailed')
    ctx.setMessage(failed)
    if (mode !== 'recovery' && !quiet) showToast(failed, 'error')
    return
  }
  const cfStates = collectCfStates(ctx.univerRef.current, state)
  const dvStates = collectDvStates(ctx.univerRef.current, state)
  const sheetProtections = [...state.editJournal.sheetProtection]
    .filter(([sheetId]) => !isSheetRemoved(state.editJournal, sheetId))
    .map(([sheetId, isProtected]) => ({ sheetId, protected: isProtected }))
  const pageSetupStates = toSavePageSetupStates(state.editJournal)
  const noteStates = collectNoteStates(ctx.univerRef.current, state)
  const pivotCacheRefreshPaths = [...state.editJournal.pivotCacheRefresh]
  // Output-area expansion after layout growth (location ref write-back); the
  // count folds into cacheRefresh.
  const pivotRefreshUpdates = [...state.editJournal.pivotRefreshUpdates].map(
    ([cachePath, update]) => ({
      cachePath,
      sheetId: update.sheetId,
      newOutputRef: update.newOutputRef,
      ...(update.relayout === undefined ? {} : { relayout: update.relayout }),
    }),
  )
  const definedNamesState = collectDefinedNamesState(ctx.univerRef.current, state)
  // The gateway fails closed when these additions ride with structural or
  // sheet changes (their coordinates entangle). Instead of bouncing the
  // user, hold them back and save in two sequential phases: structure
  // first, then the additions against the reopened session. Pre-existing
  // sheet ids are stable across saves (`sheet-<sheetId attr>`), so the
  // held ops stay addressable — ops on sheets created this session are
  // the exception and keep the explicit error.
  const hasShifts = structuralOps.length > 0 || sheetOps.length > 0
  const heldPivots = hasShifts ? pivotAdditions : []
  const heldTables = structuralOps.length > 0 ? tableAdditions : []
  const heldNames = hasShifts ? definedNamesState : null
  const splitSave = heldPivots.length > 0 || heldTables.length > 0 || heldNames !== null
  if (splitSave) {
    const addedSheetIds = state.editJournal.sheets.added
    const strandedHeld = [
      ...heldPivots.flatMap((pivot) => [pivot.sheetId, pivot.sourceSheetId]),
      ...heldTables.map((table) => table.sheetId),
    ].some((sheetId) => addedSheetIds.has(sheetId))
    if (strandedHeld) {
      if (mode !== 'recovery') {
        ctx.setMessage(t('appSaveHeldStranded'))
        if (!quiet) showToast(t('appSaveHeldStranded'), 'error')
      }
      return
    }
  }
  const total =
    edits.length +
    structuralOps.length +
    chartEdits.length +
    sheetOps.length +
    filterStates.length +
    hyperlinkEdits.length +
    cfStates.length +
    dvStates.length +
    pageSetupStates.length +
    noteStates.length +
    pivotCacheRefreshPaths.length +
    sheetProtections.length +
    (definedNamesState === null ? 0 : 1) +
    visualAdditions.length +
    visualEdits.length +
    tableAdditions.length +
    pivotAdditions.length
  if (total === 0) {
    if (mode !== 'recovery') ctx.setMessage(t('appNoEditsToSave'))
    return
  }
  // Sheet ops rebuild workbook.xml's tab list, so the save needs the final
  // on-screen order.
  const sheetOrder =
    sheetOps.length === 0
      ? []
      : (ctx.univerRef.current?.univerAPI
          .getActiveWorkbook()
          ?.getSheets()
          .map((sheet) => sheet.getSheetId()) ?? [])
  if (sheetOps.length > 0 && sheetOrder.length === 0) {
    if (mode !== 'recovery') {
      ctx.setMessage(t('appSheetOrderReadFailed'))
      if (!quiet) showToast(t('appSheetOrderReadFailed'), 'error')
    }
    return
  }
  const payload = {
    sessionId: state.file.sessionId,
    mode: mode === 'recovery' ? ('save' as const) : mode,
    edits,
    structuralOps,
    chartEdits,
    visualEdits,
    visualAdditions,
    tableAdditions,
    pivotAdditions,
    sheetOps,
    sheetOrder,
    filterStates,
    hyperlinkEdits,
    cfStates,
    dvStates,
    pageSetupStates,
    noteStates,
    pivotCacheRefreshPaths,
    pivotRefreshUpdates,
    sheetProtections,
    sparklineAdditions: toSaveSparklineAdds(state.editJournal),
    formulaValues,
    definedNamesState,
  }
  if (mode === 'recovery') {
    // Best-effort; a failure only means this tick's copy is skipped
    await window.desktopApi.writeWorkbookRecovery(payload).catch(() => ({ ok: false }))
    return
  }
  try {
    ctx.setMessage(t('appSavingEdits', { count: total }))
    const saveWorkbookEdits = ctx.saveWorkbookEdits ?? window.desktopApi.saveWorkbookEdits
    const result = await saveWorkbookEdits({
      sessionId: state.file.sessionId,
      mode,
      edits,
      structuralOps,
      chartEdits,
      visualEdits,
      visualAdditions,
      tableAdditions: splitSave && heldTables.length > 0 ? [] : tableAdditions,
      pivotAdditions: splitSave && heldPivots.length > 0 ? [] : pivotAdditions,
      sheetOps,
      sheetOrder,
      filterStates,
      hyperlinkEdits,
      cfStates,
      dvStates,
      pageSetupStates,
      noteStates,
      pivotCacheRefreshPaths,
      pivotRefreshUpdates,
      sheetProtections,
      sparklineAdditions: toSaveSparklineAdds(state.editJournal),
      formulaValues,
      definedNamesState: splitSave ? null : definedNamesState,
    })
    if (ctx.lazyWorkbookRef.current !== state) return
    if (result.status === 'canceled') {
      ctx.setMessage(t('appSaveCanceled'))
      return
    }
    if (result.status === 'failed') {
      if (result.error.targetChanged === true) {
        ctx.setPendingReload(state, true)
      }
      ctx.setMessage(result.error.message)
      if (!quiet) showToast(result.error.message, 'error')
      return
    }
    if (!splitSave) {
      ctx.openLazyWorkbook(result.file, undefined, { preserveView: true })
      const saved = t('appSaved', {
        name: result.file.name,
        touched: result.touchedEntries.length,
        total: result.file.entryCount,
      })
      ctx.setMessage(saved)
      if (!quiet) showToast(saved)
      return
    }
    const replay: SplitSaveReplay = {
      tableAdditions: heldTables,
      pivotAdditions: heldPivots,
      definedNamesState: heldNames,
    }
    const phaseOneState = ctx.openLazyWorkbook(result.file, replay, { preserveView: true })
    try {
      const second = await saveWorkbookEdits({
        sessionId: result.file.sessionId,
        mode: 'save',
        edits: [],
        structuralOps: [],
        chartEdits: [],
        visualEdits: [],
        visualAdditions: [],
        tableAdditions: heldTables,
        pivotAdditions: heldPivots,
        sheetOps: [],
        sheetOrder: [],
        filterStates: [],
        hyperlinkEdits: [],
        cfStates: [],
        dvStates: [],
        pageSetupStates: [],
        noteStates: [],
        pivotCacheRefreshPaths: [],
        pivotRefreshUpdates: [],
        sheetProtections: [],
        sparklineAdditions: [],
        // The first phase already refreshed the cached values
        formulaValues: [],
        definedNamesState: heldNames,
      })
      if (ctx.lazyWorkbookRef.current !== phaseOneState) return
      if (second.status === 'canceled') {
        ctx.setMessage(t('appSaveSecondCanceled'))
        return
      }
      if (second.status === 'failed') {
        if (second.error.targetChanged === true) {
          ctx.setPendingReload(phaseOneState, true)
        }
        ctx.setMessage(second.error.message)
        if (!quiet) showToast(second.error.message, 'error')
        return
      }
      ctx.openLazyWorkbook(second.file, undefined, { preserveView: true })
      const saved = t('appSavedTwoPhase', { name: second.file.name })
      ctx.setMessage(saved)
      if (!quiet) showToast(saved)
    } catch (error: unknown) {
      if (ctx.lazyWorkbookRef.current !== phaseOneState) return
      const failed = t('appSaveSecondFailed', {
        reason: error instanceof Error ? error.message : String(error),
      })
      ctx.setMessage(failed)
      if (!quiet) showToast(failed, 'error')
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : ''
    // Structural-shift guard (charts/tables anchored to the rows being shifted):
    // say it in plain language instead of the raw gateway error with part names
    if (message.includes('cannot shift here')) {
      ctx.setMessage(t('appStructuralShiftBlocked'))
      if (!quiet) showToast(t('appStructuralShiftBlocked'), 'error')
      return
    }
    ctx.setMessage(message || t('appSaveFailed'))
    if (!quiet) showToast(message || t('appSaveFailed'), 'error')
  }
}
