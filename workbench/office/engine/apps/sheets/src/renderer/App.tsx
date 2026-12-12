import type { EmbeddedWorkspaceAnchor } from '@genoffice/office-runtime'
import { selectSourceCell, SourceAnchorError } from './source-preview'
import {
  absRangeRef,
  activateFormulaClosure,
  applyDefinedNames,
  applyFilterCriteria,
  applyFormatPatchToRange,
  applyWorkbookNotes,
  applyRendererRestartReplay,
  cellValueBounds,
  clearLazyState,
  columnLetter,
  createRestartWorkbookSnapshot,
  captureRendererRestartReplay,
  disposeVisuals,
  ensureLazyRangeLoaded,
  journalRangeSnapshot,
  lazyCellReader,
  loadSnapshotIntoUniver,
  loadVisibleRange,
  loadWorkbookSkeleton,
  matrixBounds,
  measureImage,
  navigateToAnchor,
  preloadEntireWorkbook,
  protectSheetGuard,
  queueFormulaRecalc,
  queueSparklineInstall,
  RECALC_MAX_FAILURES,
  queueVisualInstall,
  sheetOutline,
  syncUniver,
  univerDefinedNames,
} from './univer-sync'
import {
  journalSuppression,
  type ActiveWorkbook,
  type LazyWorkbookState,
  type UniverRuntime,
  type UniverWorksheet,
} from './univer-state'
import { renameChartRefsForSheet } from './workbook-ops'
import {
  closeWorkbookAfterActiveCellCommit,
  saveWorkbookAfterActiveCellCommit,
  subscribeWorkbookCloseSave,
} from './workspace-close-save'
import { isNumericIdentifierText } from './cell-warning'
import { installWorkbookWhenReady } from './sheets-host-startup'
import {
  captureWorkbookSaveView,
  restoreWorkbookSaveView,
  type WorkbookOpenOptions,
  type WorkbookSaveView,
} from './workbook-save-view'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  resolveOfficeWorkspaceMode,
  type EmbeddedWorkspaceConnection,
} from '@genoffice/office-runtime'

import {
  CellValueType,
  getNumfmtParseValueFilter,
  InterceptorEffectEnum,
  isRealNum,
  IUndoRedoService,
  LocaleType,
  mergeLocales,
  type IRange,
  type IStyleData,
} from '@univerjs/core'
import { UniverSheetsConditionalFormattingPreset } from '@univerjs/preset-sheets-conditional-formatting'
import UniverPresetSheetsConditionalFormattingEnUS from '@univerjs/preset-sheets-conditional-formatting/locales/en-US'
import '@univerjs/preset-sheets-conditional-formatting/lib/index.css'
import {
  INTERCEPTOR_POINT,
  SheetInterceptorService,
  UniverSheetsCorePreset,
} from '@univerjs/preset-sheets-core'
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import { UniverSheetsDataValidationPreset } from '@univerjs/preset-sheets-data-validation'
import UniverPresetSheetsDataValidationEnUS from '@univerjs/preset-sheets-data-validation/locales/en-US'
import '@univerjs/preset-sheets-data-validation/lib/index.css'
import { UniverSheetsDrawingPreset } from '@univerjs/preset-sheets-drawing'
import '@univerjs/preset-sheets-drawing/lib/index.css'
import { UniverSheetsFindReplacePreset } from '@univerjs/preset-sheets-find-replace'
import UniverPresetSheetsFindReplaceEnUS from '@univerjs/preset-sheets-find-replace/locales/en-US'
import '@univerjs/preset-sheets-find-replace/lib/index.css'
import { UniverSheetsFilterPreset } from '@univerjs/preset-sheets-filter'
import UniverPresetSheetsFilterEnUS from '@univerjs/preset-sheets-filter/locales/en-US'
import '@univerjs/preset-sheets-filter/lib/index.css'
import { UniverSheetsNotePreset } from '@univerjs/preset-sheets-note'
import UniverPresetSheetsNoteEnUS from '@univerjs/preset-sheets-note/locales/en-US'
import '@univerjs/preset-sheets-note/lib/index.css'
import { UniverSheetsSortPreset } from '@univerjs/preset-sheets-sort'
import UniverPresetSheetsSortEnUS from '@univerjs/preset-sheets-sort/locales/en-US'
import '@univerjs/preset-sheets-sort/lib/index.css'
import { UniverSheetsTablePreset } from '@univerjs/preset-sheets-table'
import UniverPresetSheetsTableEnUS from '@univerjs/preset-sheets-table/locales/en-US'
import '@univerjs/preset-sheets-table/lib/index.css'
import { greenTheme } from '@univerjs/themes'
import { createUniver } from './create-univer'

import { columnIndex, columnLabel, parseAddress, parseRange } from '../domain/cell-address'
import {
  applyChartStateEdit,
  chartSupportsDataLabels,
  chartSupportsSeriesReplace,
  withDefaultBarLabels,
  type CellBounds,
} from '../domain/chart-visual'
import { InMemoryWorkbookAdapter } from '../domain/in-memory-workbook'
import { iconSetSaveable } from '../gateway/xlsx-cf'
import type {
  MenuAction,
  WorkbookFile,
  WorkbookSaveRequest,
  WorkbookVisualObject,
} from '../shared/desktop-api'
import type { PageSetupJournalState } from './edit-journal'
import {
  AUTO_FILL_COMMAND,
  AXIS_ATTR_MUTATIONS,
  BLOCKED_COMMAND_PATTERN,
  CF_MUTATIONS,
  CF_RULE_COMMAND_PATTERN,
  COPY_SHEET_COMMAND,
  DEFINED_NAME_MUTATIONS,
  DV_EDIT_COMMAND_PATTERN,
  DV_MUTATIONS,
  EMPTY_CHART_EDITS,
  FILTER_COMMAND_PATTERN,
  FILTER_MUTATIONS,
  FORMULA_MODE_MAX_CELLS,
  initialSnapshot,
  MERGE_MUTATIONS,
  MOVE_RANGE_COMMAND,
  MOVE_RANGE_MUTATION,
  NOTE_MUTATIONS,
  pixelsToCharacterWidth,
  REMOVE_NUMFMT_MUTATION,
  REORDER_RANGE_MUTATION,
  ROW_COLUMN_MUTATIONS,
  SET_NUMFMT_MUTATION,
  SET_RANGE_VALUES_MUTATION,
  SHEET_LIFECYCLE_MUTATIONS,
  SORT_COMMAND_PATTERN,
  STRUCTURAL_EDIT_COMMAND_PATTERN,
} from './app-constants'
import {
  getSourceRange as getSourceRangeImpl,
  handleCreatePivot as handleCreatePivotImpl,
  handleCreateSlicer as handleCreateSlicerImpl,
  handleEditPivotApply as handleEditPivotApplyImpl,
  handleRefreshPivot as handleRefreshPivotImpl,
  handleRemoveSlicer as handleRemoveSlicerImpl,
  handleSlicerSelectAll as handleSlicerSelectAllImpl,
  handleSlicerToggle as handleSlicerToggleImpl,
  isSelectionInPivot as isSelectionInPivotImpl,
  pivotEditInitial as pivotEditInitialImpl,
  pivotFieldOptions as pivotFieldOptionsImpl,
  refreshPivotTables as refreshPivotTablesImpl,
  type PivotActionContext,
  type PivotEditContext,
  type SlicerPickerState,
} from './pivot-actions'
import type { VisualActionContext } from './visual-actions'
import {
  activeCellLabel as activeCellLabelImpl,
  consolidateDefaultReference as consolidateDefaultReferenceImpl,
  goToReference as goToReferenceImpl,
  handleApplyAdvancedFilter as handleApplyAdvancedFilterImpl,
  handleApplyFormula as handleApplyFormulaImpl,
  handleCreateConsolidate as handleCreateConsolidateImpl,
  handleCreateSubtotal as handleCreateSubtotalImpl,
  handleInsertSymbol as handleInsertSymbolImpl,
  listDefinedNames as listDefinedNamesImpl,
  type DataToolsContext,
} from './data-tools-actions'
import { installTsvClipboardFix } from './clipboard-tsv'
import { installFilteredCopyHook } from './filtered-copy'
import {
  applyShowFormulasView,
  installFormulaTextInterceptor,
  installFormulaViewInterceptor,
} from './formula-view'
import { installCellFilenameFunction } from './cell-function'
import { installFormulaLexerFix } from './formula-lexer-fix'
import { installSheetRenameFix } from './sheet-rename-fix'
import { installSelectionWrapGuard } from './selection-wrap-fix'
import { installCopyMaterialize } from './copy-materialize'
import { applyUniverLocale } from './univer-locales'
import { installRuleDetail } from './univer-rule-detail'
import { installFormulaNullResultFix } from './formula-null-result'
import { installNumberFormatFix } from './numfmt-fix'
import { installFormulaNumericLiteralFix } from './formula-numeric-literal'
import { installRateFallback } from './rate-function'
import {
  handleRibbonCommand as handleRibbonCommandImpl,
  type RibbonCommandContext,
} from './ribbon-actions'
import {
  handleApplyHeaderFooter as handleApplyHeaderFooterImpl,
  handleExportPdf as handleExportPdfImpl,
  handlePageLayoutCommand as handlePageLayoutCommandImpl,
  recordFreezeJournal as recordFreezeJournalImpl,
  type PageLayoutContext,
} from './page-layout-actions'
import { handleSave as handleSaveImpl, type SaveContext } from './save-actions'
import { commitActiveCellEdit, type ActiveCellEditor } from './active-cell-edit'
import { installSplitSaveReplay, type SplitSaveReplay } from './split-save-replay'
import {
  applyChartEdit as applyChartEditImpl,
  applyShapeEdit as applyShapeEditImpl,
  queueChartDataSync as queueChartDataSyncImpl,
  readChartVector as readChartVectorImpl,
  type VisualSyncContext,
} from './visual-edit-sync'

import {
  isSheetRemoved,
  editJournalOriginOf,
  hyperlinkEditAt,
  journalSize,
  recordCfChange,
  recordPageSetup,
  recordDefinedNamesChange,
  recordDvChange,
  recordNoteChange,
  recordSheetProtection,
  recordFilterChange,
  recordSetNumfmt,
  recordSetRangeValues,
  recordSheetHidden,
  recordSheetDuplicate,
  recordSheetInsert,
  recordSheetOrderChange,
  recordSheetRemove,
  recordSheetRename,
  recordStructuralOp,
  shiftVisualForStructuralOp,
  removeTableAdd,
  recordSparklineAdd,
} from './edit-journal'
import { shiftPinnedCells } from './formula-closure'
import { getLang, t } from './i18n/locale'
import { netAxisDelta, screenToFile } from './view-transform'
import { selectionFormatEquals, toSelectionFormat, type SelectionFormat } from './selection-format'
import { ExcelShell } from './ExcelShell'
import { shouldUseWorkbenchCompactToolbar } from './workbench-toolbar'
import { ToastHost } from './toast'
import { AdvancedFilterDialog, type AdvancedFilterColumn } from './AdvancedFilterDialog'
import { SymbolDialog } from './SymbolDialog'
import { SlicerFieldPicker, SlicerPanels, type SlicerUiState } from './SlicerPanel'
import type { DefinedNameAction, DefinedNameRow } from './NameManagerDialog'
import {
  clearVisualSelection,
  convertibleType,
  getChartElementSelection,
  installWorkbookVisuals,
  isVisualDragActive,
  setChartDialogListener,
  setVisualSelectionListener,
  subscribeChartElementSelection,
  type ChartDialogKind,
  type ChartEditData,
  type ChartVectorRead,
  type ShapeEditChanges,
} from './WorkbookVisuals'
import { ChartFormatPane, SelectDataDialog } from './ChartPanels'
import { markRendererSessionRestartFailed } from './session-restart'
import { restartAppWorkbookSession } from './restart-hydration'

// Source sheet id of an in-flight copy-sheet command; the next insert-sheet
// mutation is that copy and must journal as a duplicate, not a blank add.
let pendingCopySource: string | undefined

export function App(): React.JSX.Element {
  const adapterRef = useRef(new InMemoryWorkbookAdapter(initialSnapshot))
  const univerRef = useRef<UniverRuntime | null>(null)
  const lazyWorkbookRef = useRef<LazyWorkbookState | null>(null)
  const restartedSessionIdsRef = useRef(new Set<string>())
  /// True while Univer's in-cell editor is open (AutoSave must not save-reload then).
  const editingCellRef = useRef(false)
  const visualDisposablesRef = useRef<{ dispose(): void }[]>([])
  const traceArrowsRef = useRef<{ disposables: { dispose(): void }[]; nextId: number }>({
    disposables: [],
    nextId: 0,
  })
  const visualInstallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sparklineDisposablesRef = useRef<{ dispose(): void }[]>([])
  const sparklineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const visualViewportKeyRef = useRef('')
  const demoVisualDisposablesRef = useRef<{ dispose(): void }[]>([])
  const demoVisualInstallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [_revision, setRevision] = useState(0)
  const [workbookFile, setWorkbookFile] = useState<WorkbookFile | null>(null)
  const [pendingEdits, setPendingEdits] = useState(0)
  const [activeCellEdit, setActiveCellEdit] = useState(false)
  const [workspaceReady, setWorkspaceReady] = useState(false)
  const [hostState, setHostState] = useState<
    | { mode: 'resolving' }
    | { mode: 'standalone' }
    | { mode: 'workbench'; connection: EmbeddedWorkspaceConnection }
    | { mode: 'failed'; error: string }
  >({ mode: 'resolving' })
  const workspaceRevisionRef = useRef<number | null>(null)
  const workspaceSaveChainRef = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    if (hostState.mode === 'standalone') {
      void window.desktopApi?.consumeNewBlankWorkbook?.()
    }
  }, [hostState])
  // The close guard lives in the main process. Univer's active cell editor is
  // not in the edit journal yet, so it contributes one synthetic pending edit
  // until `endEditingAsync(true)` has committed it.
  const closeGuardPendingEdits = pendingEdits + (activeCellEdit ? 1 : 0)
  useEffect(() => {
    const state = lazyWorkbookRef.current
    if (state)
      window.desktopApi?.notifyPendingEdits?.(closeGuardPendingEdits, state.file.sessionId)
  }, [closeGuardPendingEdits, workbookFile?.sessionId])

  useEffect(() => {
    const setEditable = (editable: boolean) =>
      univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(editable)
    const unsubscribeRestarting = window.desktopApi.onSessionRestarting((previousSessionId) => {
      const state = lazyWorkbookRef.current
      if (!state || state.file.sessionId !== previousSessionId) return
      state.restartState = 'restarting'
      setEditable(false)
      setRevision((value) => value + 1)
    })
    const unsubscribeRestarted = window.desktopApi.onSessionRestarted((payload) => {
      const state = lazyWorkbookRef.current
      if (!state) return
      const runtime = univerRef.current
      const workbook = runtime?.univerAPI.getActiveWorkbook()
      if (!runtime || !workbook) {
        lazyWorkbookRef.current = markRendererSessionRestartFailed(
          state,
          payload.previousSessionId,
          setEditable,
        )
        setRevision((value) => value + 1)
        void window.desktopApi
          .reportSessionRestartHydrationFailed(payload.previousSessionId, payload.file.sessionId)
          .catch(() => undefined)
        return
      }
      void restartAppWorkbookSession({
        stateRef: lazyWorkbookRef,
        payload,
        seen: restartedSessionIdsRef.current,
        setEditable,
        setWorkbookFile,
        setPendingEdits,
        setRevision,
        captureVisibleWorkbook: () => workbook.getSnapshot(),
        createFreshWorkbookSnapshot: (file, journal) => {
          const replay = captureRendererRestartReplay(runtime, state)
          return {
            snapshot: createRestartWorkbookSnapshot(file, journal, replay),
            replay,
          }
        },
        installVisibleWorkbook: (snapshot) => {
          const active = runtime.univerAPI.getActiveWorkbook()
          if (active) runtime.univerAPI.disposeUnit(active.getId())
          runtime.univerAPI.createWorkbook('snapshot' in snapshot ? snapshot.snapshot : snapshot)
        },
        afterFreshInstall: (installedState, fresh) => {
          applyRendererRestartReplay(runtime, installedState, fresh.replay)
        },
      }).then(({ status }) => {
        if (status === 'failed') {
          void window.desktopApi
            .reportSessionRestartHydrationFailed(payload.previousSessionId, payload.file.sessionId)
            .catch(() => undefined)
          return
        }
        if (status !== 'installed') return
        const installed = lazyWorkbookRef.current
        if (!installed || installed.file.sessionId !== payload.file.sessionId) return
        // Rebind eager metadata to the new sidecar session. The visible
        // snapshot already materializes base+journal exactly once; streaming
        // now repopulates only fresh-generation caches through that journal.
        for (const sheet of installed.file.sheets) {
          for (const pivot of sheet.pivotTables) {
            if (pivot.cachePath === null) continue
            void window.desktopApi
              .readPivotDefinition({
                sessionId: installed.file.sessionId,
                path: pivot.path,
                cachePath: pivot.cachePath,
              })
              .then((definition) => {
                if (lazyWorkbookRef.current === installed) {
                  installed.pivotDefinitions.set(pivot.path, definition)
                }
              })
              .catch(() => undefined)
          }
        }
        const worksheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
        if (worksheet) {
          queueVisualInstall(
            runtime,
            lazyWorkbookRef,
            visualDisposablesRef,
            visualInstallTimerRef,
            worksheet.getSheetId(),
            chartEditRef,
            chartVectorRef,
            shapeEditRef,
          )
          queueSparklineInstall(
            runtime,
            lazyWorkbookRef,
            sparklineDisposablesRef,
            sparklineTimerRef,
            worksheet.getSheetId(),
          )
          void loadVisibleRange(runtime, lazyWorkbookRef, worksheet, setMessage)
        }
      })
    })
    const unsubscribeFailed = window.desktopApi.onSessionRestartFailed((previousSessionId) => {
      const state = lazyWorkbookRef.current
      if (!state) return
      const failed = markRendererSessionRestartFailed(state, previousSessionId, setEditable)
      if (failed === state && state.file.sessionId !== previousSessionId) return
      lazyWorkbookRef.current = failed
      setPendingEdits(journalSize(failed.editJournal))
      setRevision((value) => value + 1)
    })
    return () => {
      unsubscribeRestarting()
      unsubscribeRestarted()
      unsubscribeFailed()
    }
  }, [])
  const [autoSave, setAutoSave] = useState(
    () => localStorage.getItem('ai-sheets-auto-save') === '1',
  )
  // Ref mirror for callbacks captured when an AI run starts
  const autoSaveRef = useRef(autoSave)
  autoSaveRef.current = autoSave
  useEffect(() => {
    localStorage.setItem('ai-sheets-auto-save', autoSave ? '1' : '0')
  }, [autoSave])
  // AutoSave tick (docs/slides parity): every 30 s and on window blur, flush
  // pending edits of the open workbook. The journal is read at tick time so
  // the interval stays stable; demo mode has no backing file and is skipped.
  useEffect(() => {
    if (!autoSave) return
    let saving = false
    const tick = () => {
      const state = lazyWorkbookRef.current
      if (
        saving ||
        !state ||
        state.restartState !== 'ready' ||
        journalSize(state.editJournal) === 0
      )
        return
      // Never while the in-cell editor is open (saving reloads the workbook
      // and would wipe the edit), and never for converted .xls/.csv imports
      // whose first save opens a Save As dialog.
      if (editingCellRef.current || state.file.needsSaveAs) return
      saving = true
      void handleSaveRef.current('save', true).finally(() => {
        saving = false
      })
    }
    const id = window.setInterval(tick, 30_000)
    window.addEventListener('blur', tick)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('blur', tick)
    }
  }, [autoSave])

  // Crash-recovery copy: independent of the AutoSave pill — a dirty
  // workbook gets a real .xlsx copy under userData every 30 s, so a force-quit or a
  // renderer crash no longer costs everything since the last manual save. A normal
  // save removes the copy; reopening a file whose copy is newer offers Restore.
  useEffect(() => {
    let writing = false
    const tick = () => {
      const state = lazyWorkbookRef.current
      if (
        writing ||
        !state ||
        state.pendingReload ||
        state.restartState !== 'ready' ||
        journalSize(state.editJournal) === 0
      )
        return
      // The in-cell editor's pending text is not in the journal yet, and a
      // converted import has no original file to recover into.
      if (editingCellRef.current || state.file.needsSaveAs) return
      writing = true
      void handleSaveRef.current('recovery').finally(() => {
        writing = false
      })
    }
    const id = window.setInterval(tick, 30_000)
    return () => window.clearInterval(id)
  }, [])
  const [message, setMessage] = useState(t('appReadyInitial'))
  useEffect(() => {
    let disposed = false
    const requireWorkbench = new URLSearchParams(window.location.search).get('host') === 'workbench'
    void resolveOfficeWorkspaceMode(window.cataOfficeWorkspace, 'spreadsheet', {
      requireWorkbench,
    }).then(
      (mode) => {
        if (disposed) return
        setHostState(mode)
        if (mode.mode === 'standalone') {
          univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(true)
        }
      },
      (error: unknown) => {
        if (disposed) return
        const message =
          error instanceof Error ? error.message : 'spreadsheet host connection failed'
        setHostState({ mode: 'failed', error: message })
        setMessage(message)
      },
    )
    return () => {
      disposed = true
    }
  }, [])
  useEffect(() => {
    const editable =
      hostState.mode === 'standalone' || (hostState.mode === 'workbench' && workspaceReady && !hostState.connection.readOnly)
    univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(editable)
  }, [hostState, workspaceReady, workbookFile?.sessionId])
  /// Zoom of the active sheet in percent, echoed by the status-bar slider.
  const [zoomPercent, setZoomPercent] = useState(100)
  const [selectionFormat, setSelectionFormat] = useState<SelectionFormat | null>(null)
  /// A1 label of the active cell, echoed live by the Name Box. Updated from
  /// the same SelectionChanged refresh that keeps selectionFormat current.
  const [activeCellA1, setActiveCellA1] = useState('')
  const [activeSheetId, setActiveSheetId] = useState('')
  const sourceAnchorRef = useRef<EmbeddedWorkspaceAnchor>(null)
  const sourceAnchorEpochRef = useRef(0)
  useEffect(() => window.cataOfficeWorkspace.onAnchorChanged(anchor => {
    sourceAnchorRef.current = anchor
    sourceAnchorEpochRef.current++
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    if (!workbook || !lazyWorkbookRef.current?.file.readOnly) return
    sourceHighlightRef.current?.dispose()
    sourceHighlightRef.current = null
    try {
      sourceHighlightRef.current = selectSourceCell(workbook, anchor)?.highlight ?? null
      setMessage(anchor?.row ? '已定位引用单元格 · 来源快照只读' : '整文件引用 · 未提供具体行列')
    } catch (error) { setMessage(error instanceof Error ? error.message : '无法定位引用位置') }
  }), [])
  const sourceHighlightRef = useRef<{ dispose(): void } | null>(null)
  const pendingSavedViewRef = useRef<WorkbookSaveView | null>(null)
  /// Non-null while the Advanced Filter dialog is open: the column choices
  /// sampled from the active filter range's header row.
  const [advancedFilterColumns, setAdvancedFilterColumns] = useState<
    readonly AdvancedFilterColumn[] | null
  >(null)
  /// True while the Insert → Symbol dialog is open.
  const [symbolDialogOpen, setSymbolDialogOpen] = useState(false)
  /// The focused floating visual (chart/shape/image); charts surface a
  /// contextual Chart Design ribbon tab while selected.
  const [selectedVisual, setSelectedVisual] = useState<WorkbookVisualObject | null>(null)
  /// Chart panels (Select Data dialog / format task pane), opened from the
  /// ribbon or the chart context menu, keyed like chart edits.
  const [chartDialog, setChartDialog] = useState<{ kind: ChartDialogKind; editKey: string } | null>(
    null,
  )
  const chartElement = useSyncExternalStore(
    subscribeChartElementSelection,
    getChartElementSelection,
  )
  /// Bumped on every visual/chart edit: journal edits merge in place, so the
  /// journal size (pendingEdits) alone misses same-target re-edits and the
  /// ribbon echo would go stale.
  const [, setVisualEditTick] = useState(0)
  /// In-session slicers (OOXML slicer part persistence: see the TODO in
  /// SlicerPanel).
  const [slicers, setSlicers] = useState<readonly SlicerUiState[]>([])
  /// Non-null while the "Insert Slicer" field picker is open.
  const [slicerPicker, setSlicerPicker] = useState<SlicerPickerState | null>(null)
  const menuActionRef = useRef<(action: MenuAction) => void>(() => {})
  /// Fresh handleSave for the AutoSave tick (assigned each render, like
  /// menuActionRef, so the interval closure never goes stale).
  const handleSaveRef = useRef<
    (mode: 'save' | 'save-as' | 'recovery', quiet?: boolean) => Promise<void>
  >(() => Promise.resolve())
  const closeSaveRef = useRef<() => Promise<void>>(() => Promise.resolve())
  const flushActiveCellEdit = useCallback(async (): Promise<boolean> => {
    if (!editingCellRef.current) return true
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const editor = (workbook ?? null) as ActiveCellEditor | null
    const committed = await commitActiveCellEdit(editor)
    if (!committed) return false
    // Univer fires SheetEditEnded while resolving endEditingAsync. Yield one
    // turn for its command event to record the committed value in our journal.
    await Promise.resolve()
    return !editingCellRef.current
  }, [])
  const refreshSelectionFormatRef = useRef<() => void>(() => {})
  const chartEditRef = useRef<(chartPath: string, edit: ChartEditData) => void>(() => {})
  const chartVectorRef = useRef<(chartPath: string, range: string) => Promise<ChartVectorRead>>(
    () => Promise.reject(new Error('Workbook not ready.')),
  )
  const shapeEditRef = useRef<(visualId: string, changes: ShapeEditChanges) => void>(() => {})
  /// A3 editing of an existing pivot: context locked when the dialog opens, used
  /// on Apply.
  const pivotEditContextRef = useRef<PivotEditContext | null>(null)
  /** App-scope refs/state bundle for the extracted pivot actions (pivot-actions.ts). */
  function pivotContext(): PivotActionContext {
    return {
      univerRef,
      lazyWorkbookRef,
      pivotEditContextRef,
      slicers,
      slicerPicker,
      setSlicers,
      setSlicerPicker,
      setMessage,
      setPendingEdits,
    }
  }

  /** App-scope refs/state bundle for the extracted visual-insert actions (visual-actions.ts). */
  function visualContext(): VisualActionContext {
    return {
      adapterRef,
      univerRef,
      lazyWorkbookRef,
      visualDisposablesRef,
      visualInstallTimerRef,
      chartEditRef,
      chartVectorRef,
      shapeEditRef,
      setMessage,
      setRevision,
      setPendingEdits,
      pivotContext,
      queueDemoVisualInstall,
      refreshLazyVisuals,
    }
  }

  /** App-scope refs/state bundle for the extracted data-tool actions (data-tools-actions.ts). */
  function dataToolsContext(): DataToolsContext {
    return { univerRef, lazyWorkbookRef, setMessage, setPendingEdits, setAdvancedFilterColumns }
  }

  function pageLayoutContext(): PageLayoutContext {
    return { univerRef, lazyWorkbookRef, setMessage, setPendingEdits }
  }

  function saveContext(): SaveContext {
    return {
      univerRef,
      lazyWorkbookRef,
      setMessage,
      openLazyWorkbook,
      setPendingReload: (state, pending) => {
        state.pendingReload = pending
        univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(!pending && !(hostState.mode === 'workbench' && hostState.connection.readOnly))
      },
    }
  }

  function visualSyncContext(): VisualSyncContext {
    return {
      adapterRef,
      univerRef,
      lazyWorkbookRef,
      chartSyncRef,
      setMessage,
      refreshLazyVisuals,
      refreshDemoVisuals,
    }
  }

  /** The shell can repeat its queued-open nudge while the renderer starts.
   * Only one picker/open request may own the workbook session at a time. */
  const workbookOpeningRef = useRef(false)

  // File renamed externally (in the shell Home list) → sync the title-bar file
  // name (the save path is synced by the main process)
  useEffect(
    () =>
      window.desktopApi?.onWorkbookRenamed?.((newName) => {
        setWorkbookFile((prev) => (prev ? { ...prev, name: newName } : prev))
      }) ?? (() => undefined),
    [],
  )

  useEffect(() => {
    setVisualSelectionListener({
      select: (visual) =>
        setSelectedVisual((current) => (current?.id === visual.id ? current : visual)),
      deselect: () => setSelectedVisual(null),
    })
    setChartDialogListener((editKey, dialog) => setChartDialog({ kind: dialog, editKey }))
    return () => {
      setVisualSelectionListener(null)
      setChartDialogListener(null)
    }
  }, [])

  // The format pane follows the chart selection; deselecting closes it.
  useEffect(() => {
    if (!selectedVisual) setChartDialog(null)
  }, [selectedVisual])

  useEffect(() => {
    const runtime = createUniver({
      // green selection/highlight instead of Univer's default blue
      theme: greenTheme,
      locale: LocaleType.EN_US,
      locales: {
        [LocaleType.EN_US]: mergeLocales(
          UniverPresetSheetsCoreEnUS,
          UniverPresetSheetsConditionalFormattingEnUS,
          UniverPresetSheetsFilterEnUS,
          UniverPresetSheetsDataValidationEnUS,
          UniverPresetSheetsNoteEnUS,
          UniverPresetSheetsFindReplaceEnUS,
          UniverPresetSheetsSortEnUS,
          UniverPresetSheetsTableEnUS,
          // sheets-ui code in 0.25.1 references these two keys, but the language
          // pack shipped without the entries — unless patched, the raw
          // "sheets-ui.info.forceStringInfo" pops up for users.
          // mergeLocales shallow-merges namespaces, so the existing entries must
          // be spread; otherwise the whole sheets-ui namespace gets overwritten
          // (the sheet-tab context menu turns into bare keys).
          {
            'sheets-ui': {
              ...(UniverPresetSheetsCoreEnUS as Record<string, Record<string, unknown>>)[
                'sheets-ui'
              ],
              info: {
                ...(
                  UniverPresetSheetsCoreEnUS as Record<
                    string,
                    Record<string, Record<string, string>>
                  >
                )['sheets-ui']?.info,
                error: 'Number stored as text',
                forceStringInfo:
                  'The value in this cell is stored as text — it will not be treated as a ' +
                  'number in formulas.',
              },
            },
          },
        ),
      },
      presets: [
        UniverSheetsCorePreset({
          container: 'univer-container',
          // header: true + toolbar: false renders only the name box + formula
          // bar (the Univer ribbon needs both flags).
          header: true,
          toolbar: false,
          contextMenu: true,
          formulaBar: true,
          footer: {
            sheetBar: true,
            statisticBar: true,
            menus: true,
            // zoom lives in the custom full-width status bar (unified with docs/slides)
            zoomSlider: false,
          },
          statusBarStatistic: true,
        }),
        UniverSheetsDrawingPreset(),
        UniverSheetsConditionalFormattingPreset(),
        UniverSheetsFilterPreset(),
        UniverSheetsDataValidationPreset(),
        UniverSheetsNotePreset(),
        UniverSheetsFindReplacePreset(),
        UniverSheetsSortPreset(),
        UniverSheetsTablePreset(),
      ],
    })
    loadSnapshotIntoUniver(runtime, initialSnapshot, 'new-workbook', 'Untitled')
    univerRef.current = runtime
    // The window always starts blank now; still consume the one-shot
    // new-blank flag so it doesn't leak into the next workbook open.
    runtime.univerAPI.getActiveWorkbook()?.setEditable(false)
    // Univer 0.25.1 also badges text parseable as date/time, phone numbers, and
    // other long numeric identifiers with "Number stored as text". Those values
    // should remain text, so clear the view type before the built-in marker
    // interceptor (priority 10). Short numeric text ("007", "20%") keeps its
    // warning.
    const dateTextDisposable = runtime.univer
      .__getInjector()
      .get(SheetInterceptorService)
      .intercept(INTERCEPTOR_POINT.CELL_CONTENT, {
        priority: 11,
        effect: InterceptorEffectEnum.Style,
        handler: (cell, _position, next) => {
          if (cell?.t === CellValueType.STRING && typeof cell.v === 'string') {
            if (isNumericIdentifierText(cell.v)) return next({ ...cell, t: undefined })
            if (isRealNum(cell.v)) return next(cell)
            const parsed = getNumfmtParseValueFilter(cell.v)
            if (parsed?.z && /[ymdhs]/i.test(parsed.z)) return next({ ...cell, t: undefined })
          }
          return next(cell)
        },
      })
    // Copying in a filtered sheet must skip hidden rows;
    // see filtered-copy.ts for why the built-in hook is not enough.
    const filteredCopyDisposable = installFilteredCopyHook(runtime)
    // Excel-compatible TSV plain text (TRUE/FALSE, quoted newlines).
    const tsvClipboardDisposable = installTsvClipboardFix(runtime)
    // Formula view: swap formula cells to their formula text per sheet.
    const formulaViewDisposable = installFormulaViewInterceptor(runtime, lazyWorkbookRef)
    // Formula bar shows harvested formula text on streamed workbooks whose
    // closure gave up; display-only, the engine never sees it.
    const formulaTextDisposable = installFormulaTextInterceptor(runtime, lazyWorkbookRef)
    // Excel-parity number-format display: empty sections, text section,
    // _/* padding, General digit fitting.
    const numberFormatFixDisposable = installNumberFormatFix(runtime)
    // CELL("filename") resolves the session's on-disk path; converted
    // imports (needsSaveAs) count as never-saved, like Excel.
    const cellFilenameDisposable = installCellFilenameFunction(runtime, () => {
      const file = lazyWorkbookRef.current?.file
      return file && !file.needsSaveAs ? (file.path ?? null) : null
    })
    // RATE converges near -100% via bisection instead of erroring.
    const rateFallbackDisposable = installRateFallback(runtime)
    // Escaped quotes ("") no longer shift lexer indices and silently
    // rewrite committed formulas.
    const formulaLexerFixDisposable = installFormulaLexerFix(runtime)
    // Decimal/scientific literals keep numeric semantics even when JS would
    // stringify them differently (financial tolerance checks such as 1e-9).
    const numericLiteralDisposable = installFormulaNumericLiteralFix(runtime)
    // Renaming a sheet to a case variant of itself is not a duplicate.
    const sheetRenameFixDisposable = installSheetRenameFix()
    // Arrow keys stop at the sheet edge instead of wrapping to the far side.
    const selectionWrapGuardDisposable = installSelectionWrapGuard(runtime)
    // Empty-value formula results (IFERROR/IF/CHOOSE over blank refs)
    // display as 0 like Excel.
    const nullResultDisposable = installFormulaNullResultFix(runtime)
    // Copy/cut load their selection into the lazy window first so streamed
    // workbooks don't serialize blanks for never-viewed rows.
    const copyMaterializeDisposable = installCopyMaterialize(runtime, lazyWorkbookRef, setMessage)
    // Univer's own UI (rule-management panels, dialogs) follows the app
    // language instead of hard-coded English.
    void applyUniverLocale(runtime, getLang())
    // Rule-management panels show what each rule actually does: list options /
    // source range, CF formula text, ⚠ on #REF! dead rules.
    const ruleDetailDisposable = installRuleDetail(runtime)
    const scrollDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.Scroll,
      (params) => {
        const { worksheet } = params
        // The event carries the true post-scroll position; getVisibleRange
        // inside loadVisibleRange lags a frame.
        const eventStart = params as { sheetViewStartRow?: number; sheetViewStartColumn?: number }
        void loadVisibleRange(
          runtime,
          lazyWorkbookRef,
          worksheet,
          setMessage,
          typeof eventStart.sheetViewStartRow === 'number' &&
            typeof eventStart.sheetViewStartColumn === 'number'
            ? { row: eventStart.sheetViewStartRow, column: eventStart.sheetViewStartColumn }
            : undefined,
        )
        let visible: ReturnType<typeof worksheet.getVisibleRange>
        try {
          visible = worksheet.getVisibleRange()
        } catch {
          // The lazy loader falls back to the top-left viewport while Univer
          // replaces its scroll controller; visual installation can wait.
          return
        }
        const viewportKey = visible
          ? `${worksheet.getSheetId()}:${visible.startRow}:${visible.endRow}:${visible.startColumn}:${visible.endColumn}`
          : worksheet.getSheetId()
        if (visualViewportKeyRef.current === viewportKey) return
        visualViewportKeyRef.current = viewportKey
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          worksheet.getSheetId(),
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
        queueSparklineInstall(
          runtime,
          lazyWorkbookRef,
          sparklineDisposablesRef,
          sparklineTimerRef,
          worksheet.getSheetId(),
        )
      },
    )
    const zoomDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetZoomChanged,
      ({ worksheet }) => {
        setZoomPercent(Math.round(worksheet.getZoom() * 100))
      },
    )
    // In-cell editor open/closed, read by the AutoSave tick: saving reloads
    // the workbook and would wipe an in-progress edit.
    const editStartDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetEditStarted,
      () => {
        editingCellRef.current = true
        setActiveCellEdit(true)
        const state = lazyWorkbookRef.current
        if (state)
          window.desktopApi?.notifyPendingEdits?.(
            journalSize(state.editJournal) + 1,
            state.file.sessionId,
          )
      },
    )
    const editEndDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetEditEnded,
      () => {
        editingCellRef.current = false
        setActiveCellEdit(false)
        const state = lazyWorkbookRef.current
        if (state) {
          const journalEdits = journalSize(state.editJournal)
          setPendingEdits(journalEdits)
          window.desktopApi?.notifyPendingEdits?.(journalEdits, state.file.sessionId)
        }
      },
    )
    const sheetDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.ActiveSheetChanged,
      ({ activeSheet }) => {
        setActiveSheetId(activeSheet.getSheetId())
        void loadVisibleRange(runtime, lazyWorkbookRef, activeSheet, setMessage)
        // formula view is per-sheet (sheetView/@showFormulas)
        applyShowFormulasView(runtime, lazyWorkbookRef.current, activeSheet.getSheetId())
        // zoom is per-sheet state; echo the new sheet's level
        setZoomPercent(Math.round(activeSheet.getZoom() * 100))
        refreshSelectionFormatRef.current()
        visualViewportKeyRef.current = ''
        if (!lazyWorkbookRef.current) {
          queueDemoVisualInstall(runtime, activeSheet.getSheetId())
        }
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          activeSheet.getSheetId(),
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
        queueSparklineInstall(
          runtime,
          lazyWorkbookRef,
          sparklineDisposablesRef,
          sparklineTimerRef,
          activeSheet.getSheetId(),
        )
      },
    )
    const editDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.BeforeSheetEditStart,
      (event) => {
        const state = lazyWorkbookRef.current
        if (!state) return
        const sheetId = event.worksheet.getSheetId()
        const sheet = state.file.sheets.find((candidate) => candidate.id === sheetId)
        if (!sheet) return
        // Pivot output is baked into the worksheet; editing it would corrupt
        // the file's pivot semantics. Protected in every load mode.
        if (
          sheet.pivotRanges.some(
            (range) =>
              event.row >= range.startRow &&
              event.row <= range.endRow &&
              event.column >= range.startColumn &&
              event.column <= range.endColumn,
          )
        ) {
          event.cancel = true
          setMessage(t('appPivotCellNoEdit'))
          return
        }
        // Fully-loaded workbooks have nothing left to stream in.
        if (state.flags.preloadComplete) return
        // Editing a cell whose original content hasn't streamed in yet would
        // silently overwrite data the user never saw. Beyond the file's used
        // range every cell is genuinely empty, so those edits are safe — and
        // so are rows/columns inserted this session (journal-owned, nothing
        // streams into them). Bounds are screen-space: structural ops shift
        // the data extent.
        const ops = state.editJournal.structuralOps.get(sheetId) ?? []
        const beyondData =
          event.row >= sheet.rowCount + netAxisDelta(ops, 'row') ||
          event.column >= sheet.columnCount + netAxisDelta(ops, 'column')
        const journalOwned =
          ops.length > 0 &&
          (screenToFile(ops, 'row', event.row) === null ||
            screenToFile(ops, 'column', event.column) === null)
        const loaded = state.loadedRanges.get(sheetId)
        const inLoaded =
          loaded !== undefined &&
          event.row >= loaded.startRow &&
          event.row <= loaded.endRow &&
          event.column >= loaded.startColumn &&
          event.column <= loaded.endColumn
        const inFrozen =
          loaded !== undefined &&
          (event.row < (sheet.freeze?.frozenRows ?? 0) ||
            event.column < (sheet.freeze?.frozenColumns ?? 0))
        if (!beyondData && !journalOwned && !inLoaded && !inFrozen) {
          event.cancel = true
          setMessage(t('appAreaStreaming'))
        }
      },
    )
    const journalDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CommandExecuted,
      (event) => {
        if (journalSuppression.active) return
        // The formula engine re-applies cached results with these execution
        // options; they are derived state, never user edits.
        const options = event.options as { fromFormula?: boolean } | undefined
        if (options?.fromFormula) return
        // The copy finished (or failed); a stale source must not claim a
        // later, unrelated insert-sheet.
        if (event.id === COPY_SHEET_COMMAND) {
          pendingCopySource = undefined
          return
        }
        const rowColumn = ROW_COLUMN_MUTATIONS[event.id]
        const merge = MERGE_MUTATIONS[event.id]
        const axisAttr = AXIS_ATTR_MUTATIONS[event.id]
        if (
          event.id !== SET_RANGE_VALUES_MUTATION &&
          event.id !== SET_NUMFMT_MUTATION &&
          !rowColumn &&
          !merge &&
          !axisAttr &&
          !SHEET_LIFECYCLE_MUTATIONS.has(event.id) &&
          event.id !== REORDER_RANGE_MUTATION &&
          !FILTER_MUTATIONS.has(event.id) &&
          !CF_MUTATIONS.has(event.id) &&
          !DV_MUTATIONS.has(event.id) &&
          !DEFINED_NAME_MUTATIONS.has(event.id) &&
          !NOTE_MUTATIONS.has(event.id) &&
          event.id !== MOVE_RANGE_MUTATION
        ) {
          return
        }
        const state = lazyWorkbookRef.current
        if (!state) {
          // Demo mode journals nothing, but chart↔data sync still applies.
          if (event.id === SET_RANGE_VALUES_MUTATION) {
            const demoParams = event.params as
              { subUnitId?: string; cellValue?: unknown } | undefined
            const bounds = cellValueBounds(demoParams?.cellValue)
            if (demoParams?.subUnitId && bounds) queueChartDataSync(demoParams.subUnitId, bounds)
          }
          return
        }
        const params = event.params as
          | {
              unitId?: string
              subUnitId?: string
              cellValue?: unknown
              range?: IRange
              ranges?: IRange[]
              name?: string
              sheet?: { id?: string; name?: string }
            }
          | undefined
        if (params?.unitId !== `file-${state.file.sha256}`) return
        if (SHEET_LIFECYCLE_MUTATIONS.has(event.id)) {
          if (event.id === 'sheet.mutation.insert-sheet') {
            const { id, name } = params.sheet ?? {}
            if (typeof id === 'string' && typeof name === 'string') {
              if (pendingCopySource !== undefined) {
                recordSheetDuplicate(state.editJournal, id, name, pendingCopySource)
                pendingCopySource = undefined
              } else {
                recordSheetInsert(state.editJournal, id, name)
              }
            }
          } else if (event.id === 'sheet.mutation.remove-sheet') {
            if (typeof params.subUnitId === 'string') {
              recordSheetRemove(state.editJournal, params.subUnitId)
            }
          } else if (event.id === 'sheet.mutation.set-worksheet-order') {
            recordSheetOrderChange(state.editJournal)
          } else if (event.id === 'sheet.mutation.set-worksheet-hidden') {
            const hidden = (params as { hidden?: number | boolean }).hidden
            if (typeof params.subUnitId === 'string' && hidden !== undefined) {
              const originallyHidden =
                state.file.sheets.find((sheet) => sheet.id === params.subUnitId)?.hidden ?? false
              recordSheetHidden(
                state.editJournal,
                params.subUnitId,
                hidden === true || hidden === 1,
                originallyHidden,
              )
            }
          } else if (typeof params.subUnitId === 'string' && typeof params.name === 'string') {
            const originalName = state.file.sheets.find(
              (sheet) => sheet.id === params.subUnitId,
            )?.name
            // The live sync matches series refs against live sheet names, so
            // in-memory refs must follow the rename (the file's own c:f refs
            // are rewritten independently at save time).
            const previousName =
              state.editJournal.sheets.renamed.get(params.subUnitId) ??
              state.editJournal.sheets.added.get(params.subUnitId)?.name ??
              originalName
            recordSheetRename(state.editJournal, params.subUnitId, params.name, originalName)
            if (previousName !== undefined && previousName !== params.name) {
              renameChartRefsForSheet(state, previousName, params.name)
            }
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Move-range carries its sheet ids inside from/to, not at top level.
        if (event.id === MOVE_RANGE_MUTATION) {
          const move = event.params as
            | {
                from?: { subUnitId?: string; value?: unknown }
                to?: { subUnitId?: string; value?: unknown }
                fromRange?: IRange
                toRange?: IRange
              }
            | undefined
          const fromSheet = move?.from?.subUnitId ?? params.subUnitId
          const toSheet = move?.to?.subUnitId ?? params.subUnitId
          const fromRange = move?.fromRange ?? matrixBounds(move?.from?.value)
          const toRange = move?.toRange ?? matrixBounds(move?.to?.value)
          if (fromSheet && fromRange) journalRangeSnapshot(runtime, state, fromSheet, fromRange)
          if (toSheet && toRange) journalRangeSnapshot(runtime, state, toSheet, toRange)
          // Moved cells feed charts too, same as value mutations.
          if (fromSheet && fromRange) queueChartDataSync(fromSheet, fromRange)
          if (toSheet && toRange) queueChartDataSync(toSheet, toRange)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Workbook-level: defined-name mutations carry no subUnitId.
        if (DEFINED_NAME_MUTATIONS.has(event.id)) {
          recordDefinedNamesChange(state.editJournal)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (!params.subUnitId) return
        if (axisAttr) {
          const attrParams = event.params as {
            ranges?: IRange[]
            rowHeight?: number | Record<number, number>
            colWidth?: number | Record<number, number>
            autoHeightInfo?: number | Record<number, number>
          }
          const uniform = axisAttr.axis === 'row' ? attrParams.rowHeight : attrParams.colWidth
          const toFileSize = (pixels: number): number =>
            axisAttr.axis === 'row'
              ? Math.round(pixels * 0.75 * 100) / 100
              : pixelsToCharacterWidth(pixels)
          for (const range of attrParams.ranges ?? []) {
            const start = axisAttr.axis === 'row' ? range.startRow : range.startColumn
            const end = axisAttr.axis === 'row' ? range.endRow : range.endColumn
            if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) continue
            if (end - start >= 100_000) continue
            const sizeKind = axisAttr.axis === 'row' ? 'set-row-size' : 'set-col-size'
            if (axisAttr.kind === 'hidden') {
              recordStructuralOp(state.editJournal, params.subUnitId, {
                kind: axisAttr.axis === 'row' ? 'set-rows-hidden' : 'set-cols-hidden',
                start,
                end,
                hidden: axisAttr.hidden === true,
              })
            } else if (axisAttr.kind === 'auto-size') {
              // Setting an explicit height ALSO emits this mutation with
              // autoHeightInfo=0 (auto off) — only auto ON resets the height.
              const info = attrParams.autoHeightInfo
              if (typeof info === 'number') {
                if (info === 1) {
                  recordStructuralOp(state.editJournal, params.subUnitId, {
                    kind: sizeKind,
                    start,
                    end,
                    size: null,
                  })
                }
              } else if (info && typeof info === 'object') {
                for (let line = start; line <= end; line += 1) {
                  if (info[line] !== 1) continue
                  recordStructuralOp(state.editJournal, params.subUnitId, {
                    kind: sizeKind,
                    start: line,
                    end: line,
                    size: null,
                  })
                }
              }
            } else if (typeof uniform === 'number') {
              recordStructuralOp(state.editJournal, params.subUnitId, {
                kind: sizeKind,
                start,
                end,
                size: toFileSize(uniform),
              })
            } else if (uniform && typeof uniform === 'object') {
              // Per-line sizes (undo restores): one op per line in the range.
              for (let line = start; line <= end; line += 1) {
                const pixels = uniform[line]
                if (typeof pixels !== 'number') continue
                recordStructuralOp(state.editJournal, params.subUnitId, {
                  kind: sizeKind,
                  start: line,
                  end: line,
                  size: toFileSize(pixels),
                })
              }
            }
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (FILTER_MUTATIONS.has(event.id)) {
          state.restartFilterStates.delete(params.subUnitId)
          state.finalizedRestartFilterSheets.delete(params.subUnitId)
          recordFilterChange(state.editJournal, params.subUnitId)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (CF_MUTATIONS.has(event.id)) {
          recordCfChange(state.editJournal, params.subUnitId)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (DV_MUTATIONS.has(event.id)) {
          if (params.subUnitId) {
            recordDvChange(state.editJournal, params.subUnitId)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (NOTE_MUTATIONS.has(event.id)) {
          if (params.subUnitId) {
            recordNoteChange(state.editJournal, params.subUnitId)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (event.id === REORDER_RANGE_MUTATION) {
          if (params.range) {
            journalRangeSnapshot(runtime, state, params.subUnitId, params.range)
            // Sorted cells feed charts too, same as value mutations.
            queueChartDataSync(params.subUnitId, params.range)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (rowColumn) {
          const range = params.range
          if (!range) return
          state.restartFilterStates.delete(params.subUnitId)
          state.finalizedRestartFilterSheets.delete(params.subUnitId)
          const index = rowColumn.axis === 'row' ? range.startRow : range.startColumn
          const count =
            rowColumn.axis === 'row'
              ? range.endRow - range.startRow + 1
              : range.endColumn - range.startColumn + 1
          if (count <= 0) return
          const structuralSheetId = params.subUnitId
          // Refs are matched by live sheet name (they follow renames).
          const structuralSheetName =
            runtime.univerAPI
              .getActiveWorkbook()
              ?.getSheetBySheetId(structuralSheetId)
              ?.getSheetName() ??
            state.file.sheets.find((sheet) => sheet.id === structuralSheetId)?.name
          const structuralOp = { kind: rowColumn.kind, index, count }
          recordStructuralOp(
            state.editJournal,
            structuralSheetId,
            structuralOp,
            structuralSheetName,
          )
          // File visuals shift on-screen too (the save shifts the file's own
          // anchors and c:f refs independently); keeping the in-memory copy in
          // the new space keeps the preview and the live data sync honest.
          state.file.visuals.forEach((visual, at) => {
            state.file.visuals[at] = shiftVisualForStructuralOp(
              visual,
              structuralSheetId,
              structuralSheetName,
              structuralOp,
            )
          })
          refreshLazyVisuals(state)
          // Univer shifted its installed cells itself, but the loaded-range
          // bookkeeping and frozen strip are now stale — refetch the viewport
          // through the updated coordinate mapping.
          state.loadedRanges.delete(params.subUnitId)
          state.frozenStripKeys.delete(params.subUnitId)
          // Pinned closure values shift with the model; pinned formulas are
          // dropped — Univer rewrote their references in the model, so a
          // stale snapshot must not be re-applied after eviction.
          const pinnedClosure = state.closure.pinned.get(params.subUnitId)
          if (pinnedClosure) {
            const shifted = shiftPinnedCells(pinnedClosure, {
              kind: rowColumn.kind,
              index,
              count,
            })
            for (const [key, cell] of [...shifted]) {
              if (cell.f !== undefined) shifted.delete(key)
            }
            state.closure.pinned.set(params.subUnitId, shifted)
          }
          // The recalc fallback reads the on-disk file; structural edits
          // desync every coordinate, so its overlays must not re-apply.
          state.recalc.overlay.clear()
          state.recalc.formulaCells.clear()
          const activeSheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
          if (activeSheet?.getSheetId() === params.subUnitId) {
            void loadVisibleRange(runtime, lazyWorkbookRef, activeSheet, setMessage)
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (merge) {
          for (const range of params.ranges ?? []) {
            if (range.endRow < range.startRow || range.endColumn < range.startColumn) continue
            recordStructuralOp(state.editJournal, params.subUnitId, {
              kind: merge,
              range: {
                startRow: range.startRow,
                endRow: range.endRow,
                startColumn: range.startColumn,
                endColumn: range.endColumn,
              },
            })
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Copy-sheet batches a large source's cellData into follow-up chunk
        // mutations; the save clones the worksheet part, so journaling them
        // as edits would duplicate (and re-encode) content the clone covers.
        if ((event.params as { __splitChunk__?: boolean } | undefined)?.__splitChunk__) return
        const recorded =
          event.id === SET_NUMFMT_MUTATION
            ? recordSetNumfmt(
                state.editJournal,
                params.subUnitId,
                params,
                editJournalOriginOf(params),
              )
            : recordSetRangeValues(
                state.editJournal,
                params.subUnitId,
                params.cellValue,
                editJournalOriginOf(params),
              )
        if (recorded.length === 0) return
        setPendingEdits(journalSize(state.editJournal))
        const contentEdited = recorded.some(
          (entry) => entry.hasValue || entry.formula !== undefined,
        )
        if (contentEdited) {
          const valueEntries = recorded.filter(
            (entry) => entry.hasValue || entry.formula !== undefined,
          )
          queueChartDataSync(params.subUnitId, {
            startRow: Math.min(...valueEntries.map((entry) => entry.row)),
            endRow: Math.max(...valueEntries.map((entry) => entry.row)),
            startColumn: Math.min(...valueEntries.map((entry) => entry.column)),
            endColumn: Math.max(...valueEntries.map((entry) => entry.column)),
          })
          // Sparkline values read live from the grid — re-render them too.
          if (
            state.editJournal.sparklineAdds.length > 0 ||
            state.file.sheets.some((sheet) => sheet.sparklines.length > 0)
          ) {
            queueSparklineInstall(
              runtime,
              lazyWorkbookRef,
              sparklineDisposablesRef,
              sparklineTimerRef,
              params.subUnitId,
            )
          }
        }
        if (
          !state.formulaMode &&
          contentEdited &&
          state.closure.status === 'unavailable' &&
          state.recalc.failures < RECALC_MAX_FAILURES
        ) {
          queueFormulaRecalc(runtime, lazyWorkbookRef, setMessage)
        } else if (
          !state.formulaMode &&
          state.closure.status !== 'active' &&
          recorded.some((entry) => entry.formula)
        ) {
          setMessage(t('appFormulaRecordedPartial'))
        }
      },
    )
    const structuralDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.BeforeCommandExecute,
      (event) => {
        const state = lazyWorkbookRef.current
        if (journalSuppression.active || !state) return
        if (CF_RULE_COMMAND_PATTERN.test(event.id)) {
          // The Univer panel offers icon sets and per-threshold icon picks
          // that only x14 can hold; block them here instead of failing the
          // whole save later.
          const rule = (
            event.params as
              | {
                  rule?: { rule?: { type?: string; config?: unknown } }
                }
              | undefined
          )?.rule?.rule
          if (rule?.type === 'iconSet' && !iconSetSaveable(rule.config)) {
            event.cancel = true
            setMessage(t('appIconSetUnsupported'))
          }
          return
        }
        if (STRUCTURAL_EDIT_COMMAND_PATTERN.test(event.id)) {
          // Row/column inserts/removals and merges are allowed in every load
          // mode: viewport reads translate screen ↔ file coordinates through
          // the journaled operation stream (view-transform.ts), and the save
          // replays the same stream against the file. Sheets carrying pivot
          // tables are the exception — a shift would desync the baked pivot
          // output from its definition.
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
          if (sheet && sheet.pivotRanges.length > 0) {
            event.cancel = true
            setMessage(t('appPivotSheetNoStructural'))
          }
          return
        }
        if (
          SORT_COMMAND_PATTERN.test(event.id) ||
          FILTER_COMMAND_PATTERN.test(event.id) ||
          event.id === MOVE_RANGE_COMMAND
        ) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          // Sorting, filtering, and range moves read/rewrite model content,
          // so partially streamed data would silently produce wrong results.
          if (!isAddedSheet && (!state.formulaMode || !state.flags.preloadComplete)) {
            event.cancel = true
            setMessage(t('appNeedFullLoadSort'))
            return
          }
          if (
            event.id === MOVE_RANGE_COMMAND &&
            state.file.sheets.find((candidate) => candidate.id === subUnitId)?.pivotRanges.length
          ) {
            event.cancel = true
            setMessage(t('appPivotSheetNoMove'))
            return
          }
          if (
            FILTER_COMMAND_PATTERN.test(event.id) &&
            subUnitId !== undefined &&
            state.filterOrigins.get(subUnitId)?.origin === 'table'
          ) {
            event.cancel = true
            setMessage(t('appTableFilterNoEdit'))
          }
          return
        }
        if (event.id === AUTO_FILL_COMMAND && !state.flags.preloadComplete) {
          const target = (event.params as { targetRange?: IRange } | undefined)?.targetRange
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
          const loaded = subUnitId === undefined ? undefined : state.loadedRanges.get(subUnitId)
          const ops =
            subUnitId === undefined ? [] : (state.editJournal.structuralOps.get(subUnitId) ?? [])
          const beyondRow = sheet === undefined ? 0 : sheet.rowCount + netAxisDelta(ops, 'row')
          const beyondColumn =
            sheet === undefined ? 0 : sheet.columnCount + netAxisDelta(ops, 'column')
          const covered =
            target !== undefined &&
            (target.startRow >= beyondRow ||
              target.startColumn >= beyondColumn ||
              (loaded !== undefined &&
                target.startRow >= loaded.startRow &&
                target.endRow <= loaded.endRow &&
                target.startColumn >= loaded.startColumn &&
                target.endColumn <= loaded.endColumn))
          if (!covered) {
            event.cancel = true
            setMessage(t('appAutofillStreaming'))
          }
          return
        }
        if (DV_EDIT_COMMAND_PATTERN.test(event.id)) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          // The save rewrites the whole section from Univer's model, so the
          // file's own rules must be in the model before any edit.
          if (!isAddedSheet && (subUnitId === undefined || !state.appliedDvSheets.has(subUnitId))) {
            event.cancel = true
            setMessage(t('appDvNeedsIndexed'))
          }
          return
        }
        if (event.id === COPY_SHEET_COMMAND) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          // The Univer-side copy clones the model, so a partially streamed
          // source would produce a copy with silently missing data.
          if (!isAddedSheet && (!state.formulaMode || !state.flags.preloadComplete)) {
            event.cancel = true
            setMessage(t('appDuplicateNeedsFullLoad'))
            return
          }
          const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
          if (sheet && sheet.pivotRanges.length > 0) {
            event.cancel = true
            setMessage(t('appPivotSheetNoDuplicate'))
            return
          }
          if (subUnitId !== undefined) pendingCopySource = subUnitId
          return
        }
        if (BLOCKED_COMMAND_PATTERN.test(event.id)) {
          event.cancel = true
          setMessage(t('appMoveRowsColsUnsaved'))
        }
      },
    )
    // File-menu accelerators (⌘O/⌘S/⇧⌘S) arrive from the main process.
    const unsubscribeMenu =
      window.desktopApi?.onMenuAction((action) => menuActionRef.current(action)) ??
      (() => undefined)
    // Close guard chose Save: run the journal save and report the outcome.
    const unsubscribeCloseSave = subscribeWorkbookCloseSave(window.desktopApi, () =>
      closeSaveRef.current(),
    )
    const selectionDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SelectionChanged,
      () => {
        refreshSelectionFormatRef.current()
        // A grid click ends any floating-visual selection.
        clearVisualSelection()
      },
    )
    // Style edits (ribbon, dialog, undo/redo, AI apply) all land as these
    // mutations; re-reading the selection keeps the ribbon echo current.
    const formatEchoDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CommandExecuted,
      ({ id }) => {
        if (
          id === SET_RANGE_VALUES_MUTATION ||
          id === SET_NUMFMT_MUTATION ||
          id === REMOVE_NUMFMT_MUTATION
        ) {
          refreshSelectionFormatRef.current()
        }
      },
    )
    const clickDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CellClicked,
      ({ worksheet, row, column }) => {
        const state = lazyWorkbookRef.current
        if (!state) return
        // A journaled link edit (set, changed, or removed) wins over the
        // file's streamed target.
        const journaled = hyperlinkEditAt(state.editJournal, worksheet.getSheetId(), row, column)
        const target =
          journaled !== undefined
            ? journaled
            : state.hyperlinkTargets.get(worksheet.getSheetId())?.get(`${row}:${column}`)
        if (target?.startsWith('http')) {
          void window.desktopApi.openExternal(target)
        } else if (target?.startsWith('#')) {
          navigateToAnchor(runtime, target.slice(1), setMessage)
        }
      },
    )
    return () => {
      unsubscribeMenu()
      unsubscribeCloseSave()
      dateTextDisposable.dispose()
      filteredCopyDisposable.dispose()
      tsvClipboardDisposable.dispose()
      formulaViewDisposable.dispose()
      formulaTextDisposable.dispose()
      numberFormatFixDisposable.dispose()
      cellFilenameDisposable.dispose()
      rateFallbackDisposable.dispose()
      formulaLexerFixDisposable.dispose()
      numericLiteralDisposable.dispose()
      sheetRenameFixDisposable.dispose()
      selectionWrapGuardDisposable.dispose()
      nullResultDisposable.dispose()
      copyMaterializeDisposable.dispose()
      ruleDetailDisposable()
      scrollDisposable.dispose()
      zoomDisposable.dispose()
      editStartDisposable.dispose()
      editEndDisposable.dispose()
      sheetDisposable.dispose()
      editDisposable.dispose()
      journalDisposable.dispose()
      structuralDisposable.dispose()
      selectionDisposable.dispose()
      formatEchoDisposable.dispose()
      clickDisposable.dispose()
      if (visualInstallTimerRef.current) clearTimeout(visualInstallTimerRef.current)
      sourceHighlightRef.current?.dispose()
      sourceHighlightRef.current = null
      disposeVisuals(visualDisposablesRef.current)
      visualViewportKeyRef.current = ''
      const lazyState = lazyWorkbookRef.current
      lazyWorkbookRef.current = null
      clearLazyState(lazyState)
      if (lazyState) {
        void window.desktopApi.closeWorkbook(lazyState.file.sessionId)
      }
      runtime.univer.dispose()
      univerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!univerRef.current || hostState.mode !== 'workbench') return
    const connection = hostState.connection
    let disposed = false
    void Promise.resolve()
      .then(async () => {
        const anchorEpoch = sourceAnchorEpochRef.current
        const loaded = await window.cataOfficeWorkspace.load()
        if (anchorEpoch === sourceAnchorEpochRef.current) sourceAnchorRef.current = loaded.anchor ?? null
        if (
          loaded.sessionId !== connection.sessionId ||
          loaded.kind !== 'spreadsheet' ||
          loaded.revision !== connection.revision
        ) {
          throw new Error('spreadsheet workspace changed while opening')
        }
        const opened = await window.desktopApi.openWorkspaceWorkbook(loaded.bytes, loaded.displayName)
        if (disposed) {
          await window.desktopApi.closeWorkbook(opened.sessionId).catch(() => undefined)
          return
        }
        openLazyWorkbook({ ...opened, readOnly: connection.readOnly === true })
        workspaceRevisionRef.current = loaded.revision
        setWorkspaceReady(true)
        univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(!connection.readOnly)
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setWorkspaceReady(false)
          univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(false)
          setMessage(
            error instanceof Error ? error.message : 'spreadsheet workspace failed to open',
          )
        }
      })
    return () => {
      disposed = true
      workspaceRevisionRef.current = null
      setWorkspaceReady(false)
      univerRef.current?.univerAPI.getActiveWorkbook()?.setEditable(false)
    }
  }, [hostState])

  const saveWorkspaceWorkbook = useCallback(async (request: WorkbookSaveRequest) => {
    const previous = workspaceSaveChainRef.current.catch(() => undefined)
    const result = previous.then(async () => {
      const expectedRevision = workspaceRevisionRef.current
      if (expectedRevision === null) throw new Error('spreadsheet workspace is unavailable')
      const serialized = await window.desktopApi.serializeWorkspaceWorkbook(request)
      const saved = await window.cataOfficeWorkspace.save({
        expectedRevision,
        bytes: serialized.bytes,
      })
      workspaceRevisionRef.current = saved.revision
      const name = lazyWorkbookRef.current?.file.name ?? 'Workbook.xlsx'
      const file = await window.desktopApi.openWorkspaceWorkbook(serialized.bytes, name)
      return {
        status: 'success' as const,
        file,
        touchedEntries: [...serialized.touchedEntries],
        warnings: [],
      }
    })
    workspaceSaveChainRef.current = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }, [])

  useEffect(() => {
    const target = window as unknown as Record<string, unknown>
    target.__aisheets = {
      getWorkspaceState: () => ({
        ready: workspaceReady,
        sessionRevision: workspaceRevisionRef.current,
        pendingEdits: closeGuardPendingEdits,
      }),
      getActiveSheetId: () =>
        univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId() ?? null,
      getCellValue: (address: string) =>
        univerRef.current?.univerAPI
          .getActiveWorkbook()
          ?.getActiveSheet()
          ?.getRange(address)
          .getValue() ?? null,
      setCellValue: (address: string, value: string | number | boolean) => {
        const range = univerRef.current?.univerAPI
          .getActiveWorkbook()
          ?.getActiveSheet()
          ?.getRange(address)
        if (!range) return false
        range.setValue(value)
        return true
      },
    }
    return () => {
      delete target.__aisheets
    }
  }, [closeGuardPendingEdits, workspaceReady])

  function queueDemoVisualInstall(runtime: UniverRuntime, sheetId: string): void {
    if (demoVisualInstallTimerRef.current) clearTimeout(demoVisualInstallTimerRef.current)
    demoVisualInstallTimerRef.current = setTimeout(function install() {
      demoVisualInstallTimerRef.current = null
      if (lazyWorkbookRef.current) return
      if (runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId() !== sheetId) return
      if (isVisualDragActive()) {
        demoVisualInstallTimerRef.current = setTimeout(install, 100)
        return
      }
      disposeVisuals(demoVisualDisposablesRef.current)
      const visuals = adapterRef.current
        .getSnapshot()
        .sheets.flatMap((sheet) => sheet.visuals ?? [])
      demoVisualDisposablesRef.current =
        visuals.length === 0
          ? []
          : installWorkbookVisuals(
              runtime,
              { sessionId: 'demo-workbook', visuals },
              sheetId,
              {
                edits: EMPTY_CHART_EDITS,
                onEdit: (editKey, edit) => chartEditRef.current(editKey, edit),
                readVector: (editKey, range) => chartVectorRef.current(editKey, range),
              },
              { onEdit: (visualId, changes) => shapeEditRef.current(visualId, changes) },
            )
    }, 100)
  }

  function queueDemoVisualInstallForActiveSheet(): void {
    const runtime = univerRef.current
    const sheetId = runtime?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (runtime && sheetId) queueDemoVisualInstall(runtime, sheetId)
  }

  /** Default worksheet names carry no content signal, so they never name the file. */
  const DEFAULT_SHEET_NAME_RE = /^(sheet|工作表|ワークシート|シート)\s*\d*$/i

  /** Waits for every plan submitted during one AI run, then persists all
   * successful writes in one save. A canceled/failed Save As leaves both the
   * journal and inline undo available. */
  function handleUndo(): void {
    if (lazyWorkbookRef.current) {
      void univerRef.current?.univerAPI.undo()
      return
    }
    try {
      const receipt = adapterRef.current.undo()
      // Rebuild instead of patching: undo can remove cells and reverse
      // structural changes, neither of which syncUniver can express.
      loadSnapshotIntoUniver(
        univerRef.current,
        adapterRef.current.getSnapshot(),
        'new-workbook',
        'Untitled',
      )
      queueDemoVisualInstallForActiveSheet()
      setRevision(receipt.revision)
      setMessage(t('appUndoCommitted', { revision: receipt.revision }))
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : t('appUndoFailed'))
    }
  }

  /// QAT Redo: workbook history via Univer, same path as the app menu's ⇧⌘Z
  /// (the demo adapter has no redo, matching the menu's behavior).
  function handleRedo(): void {
    void univerRef.current?.univerAPI.redo()
  }

  /** App-scope refs/state bundle for the extracted ribbon dispatcher (ribbon-actions.ts). */
  function ribbonContext(): RibbonCommandContext {
    return {
      univerRef,
      lazyWorkbookRef,
      traceArrowsRef,
      sparklineDisposablesRef,
      sparklineTimerRef,
      chartEditRef,
      shapeEditRef,
      refreshSelectionFormatRef,
      selectedVisual,
      selectedChart,
      setMessage,
      setChartDialog,
      setSymbolDialogOpen,
      setPendingEdits,
      visualContext,
      dataToolsContext,
      pivotContext,
      recordFreezeJournal: (sheetId, rows, columns) =>
        recordFreezeJournalImpl(pageLayoutContext(), sheetId, rows, columns),
      handlePageLayoutCommand: (rest) => handlePageLayoutCommandImpl(pageLayoutContext(), rest),
      handleExportPdf: () => handleExportPdfImpl(pageLayoutContext()),
    }
  }

  function handleRibbonCommand(command: string): void {
    handleRibbonCommandImpl(ribbonContext(), command)
  }

  function selectionStyle(
    range: NonNullable<ReturnType<ActiveWorkbook['getActiveRange']>>,
  ): IStyleData {
    // Resolves interned style references and merges row/col/sheet styles —
    // raw getCellData().s can be a style-id string with no fields on it.
    return range.getCellStyleData() ?? {}
  }

  function anchorCellValue(): number | string | null {
    try {
      const value = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()?.getValue()
      return typeof value === 'number' || typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }

  refreshSelectionFormatRef.current = () => {
    const range = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()
    if (!range) {
      setSelectionFormat(null)
      setActiveCellA1('')
      return
    }
    setActiveCellA1(`${columnLetter(range.getColumn())}${range.getRow() + 1}`)
    let pattern: string
    try {
      pattern = range.getNumberFormat()
    } catch {
      // A disposing workbook can race the read; keep the last echo.
      return
    }
    const next = toSelectionFormat(selectionStyle(range), pattern, selectionLinkTarget(range))
    setSelectionFormat((previous) => (selectionFormatEquals(previous, next) ? previous : next))
  }

  function selectionLinkTarget(
    range: NonNullable<ReturnType<ActiveWorkbook['getActiveRange']>>,
  ): string | null {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return null
    const row = range.getRow()
    const column = range.getColumn()
    const journaled = hyperlinkEditAt(state.editJournal, sheetId, row, column)
    if (journaled !== undefined) return journaled
    return state.hyperlinkTargets.get(sheetId)?.get(`${row}:${column}`) ?? null
  }

  function openLazyWorkbook(opened: WorkbookFile, replay?: SplitSaveReplay, options?: WorkbookOpenOptions): LazyWorkbookState {
    sourceHighlightRef.current?.dispose()
    sourceHighlightRef.current = null
    const installed = installSplitSaveReplay(opened, replay)
    const replayed = installed.file
    const selected: WorkbookFile = {
      ...replayed,
      visuals: replayed.visuals.map((visual) =>
        visual.kind === 'chart' && visual.chart !== undefined
          ? { ...visual, chart: withDefaultBarLabels(visual.chart) }
          : visual,
      ),
    }
    // Capture the latest view now, after the save finished and just before
    // disposing its workbook. Navigation during an in-flight save is retained.
    const savedView = captureWorkbookSaveView(univerRef.current, options, pendingSavedViewRef.current)
    pendingSavedViewRef.current = savedView
    setWorkbookFile(selected)
    const previous = lazyWorkbookRef.current
    if (previous) {
      clearLazyState(previous)
      void window.desktopApi.closeWorkbook(previous.file.sessionId).catch(() => undefined)
    }
    if (demoVisualInstallTimerRef.current) {
      clearTimeout(demoVisualInstallTimerRef.current)
      demoVisualInstallTimerRef.current = null
    }
    disposeVisuals(demoVisualDisposablesRef.current)
    demoVisualDisposablesRef.current = []
    const state: LazyWorkbookState = {
      pendingReload: false,
      restartState: 'ready',
      file: selected,
      generation: Date.now(),
      loadedRanges: new Map(),
      loadingKeys: new Map(),
      retryTimers: new Map(),
      appliedMerges: new Map(),
      appliedRowKeys: new Map(),
      sheetProtections: new Map(),
      uninstalledDefinedNames: installed.uninstalledDefinedNames,
      appliedCfSheets: new Set(),
      appliedFilterSheets: new Set(),
      appliedDvSheets: new Set(),
      hyperlinkTargets: new Map(),
      frozenStripKeys: new Map(),
      filterOrigins: new Map(),
      restartFilterStates: new Map(),
      finalizedRestartFilterSheets: new Set(),
      showFormulaSheets: new Set(
        selected.sheets.filter((sheet) => sheet.showFormulas).map((sheet) => sheet.id),
      ),
      formulaMode:
        !selected.readOnly && selected.sheets.reduce((sum, sheet) => sum + sheet.rowCount * sheet.columnCount, 0) <=
        FORMULA_MODE_MAX_CELLS,
      editJournal: installed.editJournal,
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
    // Column outline levels arrive with the sheet metadata; seed them now.
    for (const sheet of selected.sheets) {
      for (const columnWidth of sheet.columnWidths) {
        if (columnWidth.outlineLevel === undefined && !columnWidth.collapsed) continue
        const cols = sheetOutline(state, sheet.id).cols
        const endColumn = Math.min(columnWidth.endColumn, sheet.columnCount - 1)
        for (let column = columnWidth.startColumn; column <= endColumn; column += 1) {
          cols.set(column, {
            level: columnWidth.outlineLevel ?? 0,
            collapsed: columnWidth.collapsed ?? false,
          })
        }
      }
    }
    lazyWorkbookRef.current = state
    // Pivot definitions load eagerly so refresh (a synchronous apply step)
    // never waits on IPC. Best effort: a failed parse just disables refresh.
    for (const sheet of selected.sheets) {
      for (const pivot of sheet.pivotTables) {
        if (pivot.cachePath === null) continue
        void window.desktopApi
          .readPivotDefinition({
            sessionId: selected.sessionId,
            path: pivot.path,
            cachePath: pivot.cachePath,
          })
          .then((definition) => {
            if (lazyWorkbookRef.current === state) {
              state.pivotDefinitions.set(pivot.path, definition)
            }
          })
          .catch(() => undefined)
      }
    }
    // Dev-only diagnosis hooks: e2e drivers dump journal state and dispatch
    // Univer commands (drag interactions are hard to synthesize over CDP).
    if (import.meta.env.DEV) {
      ;(window as unknown as Record<string, unknown>).__journal = state.editJournal
      ;(window as unknown as Record<string, unknown>).__univerAPI = univerRef.current?.univerAPI
    }
    setRevision(0)
    setPendingEdits(journalSize(state.editJournal))
    // Slicers belong to the previous workbook's session only; switching files
    // invalidates them.
    setSlicers([])
    setSlicerPicker(null)
    disposeVisuals(visualDisposablesRef.current)
    loadWorkbookSkeleton(univerRef.current, selected)
    applyWorkbookNotes(univerRef.current, selected)
    applyDefinedNames(univerRef.current, selected, state)
    const runtime = univerRef.current
    if (runtime) {
      installWorkbookWhenReady<UniverWorksheet, ActiveWorkbook>({
        isCurrent: () => lazyWorkbookRef.current === state,
        getActiveWorkbook: () => runtime.univerAPI.getActiveWorkbook(),
        install: (workbook, worksheet) => {
          let restoredView = false
          if (savedView) {
            const restored = restoreWorkbookSaveView(runtime, savedView)
            if (!restored) return false
            worksheet = restored.worksheet
            restoredView = restored.restored
            pendingSavedViewRef.current = null
          }
          if (selected.readOnly && hostState.mode === 'workbench') {
            try {
              const sourceSheet = selectSourceCell(workbook, sourceAnchorRef.current)
              if (sourceSheet) { worksheet = sourceSheet.worksheet; sourceHighlightRef.current = sourceSheet.highlight; restoredView = true }
              workbook.setEditable(false)
              setMessage('来源快照 · 只读 · 显示源文件保存的数值')
            } catch (error) {
              if (!(error instanceof SourceAnchorError)) return false
              setMessage(error.message)
            }
          }
          // Register existing file tables so Univer renders filter dropdowns
          // and banding. This is visual-only (the journal is empty for file
          // tables), so failures are swallowed — the data is still usable.
          for (const sheet of selected.sheets) {
            if (sheet.tables.length === 0) continue
            const ws = workbook.getSheetBySheetId(sheet.id)
            if (!ws) continue
            for (let index = 0; index < sheet.tables.length; index += 1) {
              const table = sheet.tables[index]!
              const tableId = `file-table-${sheet.id}-${index}`
              const tableName = `Table${index + 1}_${sheet.id.slice(0, 6)}`
              try {
                void ws.addTable(tableName, table.range, tableId)
              } catch {
                // Best-effort: skip if Univer rejects (e.g. overlapping ranges)
              }
            }
          }
          for (let index = 0; index < (replay?.tableAdditions.length ?? 0); index += 1) {
            const table = replay!.tableAdditions[index]!
            const ws = workbook.getSheetBySheetId(table.sheetId)
            if (!ws) continue
            try {
              void ws.addTable(table.name, table.area, `held-table-${table.sheetId}-${index}`)
            } catch {
              // The journal remains authoritative if Univer cannot render it.
            }
          }
          // apply the opening sheet's formula view (sheetView/@showFormulas)
          applyShowFormulasView(runtime, state, worksheet.getSheetId())
          queueVisualInstall(
            runtime,
            lazyWorkbookRef,
            visualDisposablesRef,
            visualInstallTimerRef,
            worksheet.getSheetId(),
            chartEditRef,
            chartVectorRef,
            shapeEditRef,
          )
          try {
            if (!restoredView) worksheet.scrollToCell(0, 0)
          } catch {
            // A workbook opened during startup (the shell's queued-open nudge)
            // can land before Univer's Rendered lifecycle registers the scroll
            // render controller, and the facade then throws a redi
            // QuantityCheckError. The fresh view is already at the origin, so
            // skipping the reset is harmless.
          }
          void loadVisibleRange(runtime, lazyWorkbookRef, worksheet, setMessage)
          if (state.formulaMode) {
            void preloadEntireWorkbook(runtime, lazyWorkbookRef, setMessage)
          } else if (!selected.readOnly) {
            // Deferred so first paint and initial streaming win the sidecar.
            setTimeout(() => {
              void activateFormulaClosure(runtime, lazyWorkbookRef, setMessage)
            }, 1500)
          }
        },
        onUnavailable: () => {
          if (lazyWorkbookRef.current === state) {
            setMessage('Spreadsheet renderer did not become ready in time.')
          }
        },
      })
    }
    return state
  }

  async function handleInspectWorkbook(): Promise<void> {
    if (hostState.mode !== 'standalone') return
    if (workbookOpeningRef.current) return
    workbookOpeningRef.current = true
    try {
      if (!window.desktopApi) {
        throw new Error(t('appBridgeUnavailable'))
      }
      const selected = await window.desktopApi.selectWorkbook()
      if (!selected) {
        setMessage(t('appOpenCanceled'))
        return
      }
      openLazyWorkbook(selected)
      setMessage(t('appOpened', { name: selected.name }))
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : t('appOpenFailed'))
    } finally {
      workbookOpeningRef.current = false
    }
  }

  async function persistWorkbook(
    mode: 'save' | 'save-as' | 'recovery',
    quiet = false,
  ): Promise<void> {
    if (hostState.mode === 'workbench') {
      if (!workspaceReady) return
      if (mode === 'save-as') return
      // The workspace itself is the crash-recovery destination. Unlike the
      // standalone recovery copy, it is sender-bound and atomically owned by
      // the outer editor host, so a quiet recovery tick is a normal save.
      return handleSaveImpl(
        { ...saveContext(), saveWorkbookEdits: saveWorkspaceWorkbook },
        mode === 'recovery' ? 'save' : mode,
        quiet,
      )
    }
    if (hostState.mode !== 'standalone') return
    return handleSaveImpl(saveContext(), mode, quiet)
  }
  async function handleSave(mode: 'save' | 'save-as' | 'recovery', quiet = false): Promise<void> {
    if (!(await saveWorkbookAfterActiveCellCommit({
      commitActiveCellEdit: flushActiveCellEdit,
      persist: () => persistWorkbook(mode, quiet),
    }))) {
      if (!quiet) setMessage('Finish the active cell edit before saving.')
    }
  }
  closeSaveRef.current = async () => {
    const saved = await closeWorkbookAfterActiveCellCommit({
      commitActiveCellEdit: flushActiveCellEdit,
      hasPendingEdits: () => {
        const state = lazyWorkbookRef.current
        return state !== null && journalSize(state.editJournal) > 0
      },
      persist: () => persistWorkbook('save'),
      reportCloseSaveResult: (ok) => window.desktopApi?.reportCloseSaveResult?.(ok),
    })
    if (!saved && editingCellRef.current) {
      setMessage('Finish the active cell edit before closing.')
    }
  }
  function sortColumnOptions(): { label: string; colIndex: number }[] {
    const range = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()
    if (!range) return []
    const start = range.getColumn()
    const width = Math.min(range.getWidth(), 26)
    return Array.from({ length: width }, (_, offset) => ({
      label: t('appColumnLabel', { col: columnLabel(start + offset) }),
      colIndex: start + offset,
    }))
  }

  menuActionRef.current = (action) => {
    if (hostState.mode !== 'standalone') {
      if (action === 'save' && hostState.mode === 'workbench') void handleSave('save')
      return
    }
    if (action === 'open') {
      void handleInspectWorkbook()
    } else if (action === 'export-pdf') {
      void handleExportPdfImpl(pageLayoutContext())
    } else if (action === 'undo' || action === 'redo') {
      // The shell's own text fields (AI prompt, dialog inputs) keep native
      // text undo; everywhere else ⌘Z means workbook history.
      const active = document.activeElement
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
        document.execCommand(action)
      } else if (action === 'undo') {
        void univerRef.current?.univerAPI.undo()
      } else {
        void univerRef.current?.univerAPI.redo()
      }
    } else {
      void handleSave(action)
    }
  }
  handleSaveRef.current = handleSave
  /// Re-renders the floating visuals after a journal mutation (edits and
  /// their undo/redo closures share it).
  function refreshLazyVisuals(state: LazyWorkbookState): void {
    const runtime = univerRef.current
    if (!runtime || lazyWorkbookRef.current !== state) return
    setPendingEdits(journalSize(state.editJournal))
    setVisualEditTick((tick) => tick + 1)
    const sheetId = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (sheetId) {
      queueVisualInstall(
        runtime,
        lazyWorkbookRef,
        visualDisposablesRef,
        visualInstallTimerRef,
        sheetId,
        chartEditRef,
        chartVectorRef,
        shapeEditRef,
      )
    }
  }

  function refreshDemoVisuals(): void {
    if (lazyWorkbookRef.current) return
    setVisualEditTick((tick) => tick + 1)
    queueDemoVisualInstallForActiveSheet()
  }

  const chartSyncRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null
    dirty: Map<string, CellBounds>
  }>({ timer: null, dirty: new Map() })

  function queueChartDataSync(sheetId: string, bounds: CellBounds): void {
    queueChartDataSyncImpl(visualSyncContext(), sheetId, bounds)
  }

  chartEditRef.current = (editKey, edit) => applyChartEditImpl(visualSyncContext(), editKey, edit)
  chartVectorRef.current = (editKey, rangeText) =>
    readChartVectorImpl(visualSyncContext(), editKey, rangeText)
  shapeEditRef.current = (visualId, changes) =>
    applyShapeEditImpl(visualSyncContext(), visualId, changes)

  // Ribbon echo of the selected chart; a live lookup so deletion, file
  // switches, and pending type edits reflect without extra bookkeeping.
  const selectedChart = (() => {
    if (!selectedVisual || selectedVisual.kind !== 'chart') return null
    const state = lazyWorkbookRef.current
    const live: WorkbookVisualObject | undefined = state
      ? [...state.file.visuals, ...state.editJournal.visualAdds].find(
          (candidate) => candidate.id === selectedVisual.id,
        )
      : (adapterRef.current.findVisual(selectedVisual.id) ?? undefined)
    if (!live?.chart || (state && state.editJournal.visualEdits.get(live.id)?.remove)) return null
    const pending =
      state && live.chartPath ? state.editJournal.chartEdits.get(live.chartPath) : undefined
    const currentChart = pending ? applyChartStateEdit(live.chart, pending) : live.chart
    const convertible = convertibleType(live.chart)
    const currentType = pending?.chartType ?? convertible
    const isPie =
      currentType !== null
        ? currentType === 'pie' || currentType === 'doughnut'
        : live.chart.chartTypes.some((type) => type.includes('pie') || type.includes('doughnut'))
    return {
      title: pending?.title ?? live.chart.title,
      convertible,
      currentType,
      canEdit: !state || live.chartPath !== undefined || live.id.startsWith('added-'),
      isPie,
      hasAxes: currentType !== null && !isPie,
      // A pending conversion always lands on a labelable family.
      canLabel: pending?.chartType !== undefined || chartSupportsDataLabels(live.chart.chartTypes),
      seriesCount: currentChart.series.length,
      categoryCount: currentChart.series[0]?.categories.length ?? 0,
      series: currentChart.series,
      legend: pending?.legend ?? live.chart.legend,
      axisTitles: { ...live.chart.axisTitles, ...pending?.axisTitles },
      dataLabels: pending?.dataLabels ?? live.chart.dataLabels,
      grouping: pending?.grouping ?? live.chart.grouping,
    }
  })()

  const activePageLayout = (() => {
    const worksheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
    const journalState = worksheet
      ? (lazyWorkbookRef.current?.editJournal.pageSetup.get(worksheet.getSheetId()) ?? {})
      : {}
    return {
      ...journalState,
      showGridlines:
        journalState.showGridlines ?? (worksheet ? !worksheet.hasHiddenGridLines() : true),
    }
  })()

  // Chart panels resolve their chart live (pending edits applied), so every
  // control reflects the state the next save would write.
  const chartDialogTarget = (() => {
    if (!chartDialog) return null
    const state = lazyWorkbookRef.current
    const live: WorkbookVisualObject | undefined = state
      ? [...state.file.visuals, ...state.editJournal.visualAdds].find(
          (candidate) =>
            candidate.chartPath === chartDialog.editKey || candidate.id === chartDialog.editKey,
        )
      : (adapterRef.current.findVisual(chartDialog.editKey) ?? undefined)
    // A visual pending removal must not keep a live panel producing edits.
    if (!live?.chart || (state && state.editJournal.visualEdits.get(live.id)?.remove)) return null
    const pending =
      state && live.chartPath ? state.editJournal.chartEdits.get(live.chartPath) : undefined
    return {
      visualId: live.id,
      chart: applyChartStateEdit(live.chart, pending),
      supported: chartSupportsSeriesReplace(live.chart.chartTypes),
    }
  })()

  return (
    <>
      <ToastHost />
      {chartDialog && chartDialogTarget && chartDialog.kind === 'format' && (
        <ChartFormatPane
          chart={chartDialogTarget.chart}
          element={
            chartElement?.visualId === chartDialogTarget.visualId ? chartElement.element : null
          }
          onEdit={(edit) => chartEditRef.current(chartDialog.editKey, edit)}
          onClose={() => setChartDialog(null)}
        />
      )}
      {chartDialog && chartDialogTarget && chartDialog.kind === 'select-data' && (
        <SelectDataDialog
          chart={chartDialogTarget.chart}
          supported={chartDialogTarget.supported}
          readVector={(range) => chartVectorRef.current(chartDialog.editKey, range)}
          onApply={(edit) => chartEditRef.current(chartDialog.editKey, edit)}
          onClose={() => setChartDialog(null)}
        />
      )}
      <ExcelShell
        workbenchCompact={shouldUseWorkbenchCompactToolbar(hostState.mode)}
        pageLayout={activePageLayout}
        selectionFormat={selectionFormat}
        statusMessage={message}
        onUndo={handleUndo}
        onCommand={handleRibbonCommand}
        zoomPercent={zoomPercent}
        canSave={closeGuardPendingEdits > 0}
        workspaceDirty={activeCellEdit}
        onSave={() => void handleSave('save')}
        onRedo={handleRedo}
        autoSave={autoSave}
        onAutoSaveChange={setAutoSave}
        selectedChart={selectedChart}
        onGetSortColumns={sortColumnOptions}
        onGetSheetProtection={sheetProtectionEcho}
        onGetDefinedNames={definedNameRows}
        onDefinedNameAction={handleDefinedNameAction}
        onGetPivotFields={() => pivotFieldOptionsImpl(pivotContext())}
        onGetSourceRange={() => getSourceRangeImpl(pivotContext())}
        onCreatePivot={(config) => handleCreatePivotImpl(pivotContext(), config)}
        onGetPivotEditSeed={() => pivotEditInitialImpl(pivotContext())}
        onEditPivot={(config) => handleEditPivotApplyImpl(pivotContext(), config)}
        onRefreshPivot={() => handleRefreshPivotImpl(pivotContext())}
        onIsSelectionInPivot={() => isSelectionInPivotImpl(pivotContext())}
        onGetActiveCell={() => activeCellLabelImpl(dataToolsContext())}
        onGetAnchorValue={anchorCellValue}
        activeCellA1={activeCellA1}
        onGoToReference={(ref) => goToReferenceImpl(dataToolsContext(), ref)}
        onListDefinedNames={() => listDefinedNamesImpl(dataToolsContext())}
        onApplyFormula={(formula) => handleApplyFormulaImpl(dataToolsContext(), formula)}
        onCreateSubtotal={(config) => handleCreateSubtotalImpl(dataToolsContext(), config)}
        onCreateConsolidate={(config) => handleCreateConsolidateImpl(dataToolsContext(), config)}
        onGetConsolidateDefault={() => consolidateDefaultReferenceImpl(dataToolsContext())}
        onApplyHeaderFooter={(result) => handleApplyHeaderFooterImpl(pageLayoutContext(), result)}
      />
      {advancedFilterColumns !== null && (
        <AdvancedFilterDialog
          columns={advancedFilterColumns}
          onApply={(criteria) => handleApplyAdvancedFilterImpl(dataToolsContext(), criteria)}
          onClose={() => setAdvancedFilterColumns(null)}
        />
      )}
      {symbolDialogOpen && (
        <SymbolDialog
          onInsert={(char) => handleInsertSymbolImpl(dataToolsContext(), char)}
          onClose={() => setSymbolDialogOpen(false)}
        />
      )}
      {slicerPicker !== null && (
        <SlicerFieldPicker
          fields={slicerPicker.fields}
          onPick={(field) => handleCreateSlicerImpl(pivotContext(), field)}
          onClose={() => setSlicerPicker(null)}
        />
      )}
      <SlicerPanels
        slicers={slicers}
        onToggle={(slicerId, member) => handleSlicerToggleImpl(pivotContext(), slicerId, member)}
        onSelectAll={(slicerId) => handleSlicerSelectAllImpl(pivotContext(), slicerId)}
        onRemove={(slicerId) => handleRemoveSlicerImpl(pivotContext(), slicerId)}
      />
    </>
  )

  function definedNameRows(): {
    names: DefinedNameRow[]
    sheets: { id: string; name: string }[]
  } {
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const sheets =
      workbook?.getSheets().map((sheet) => ({
        id: sheet.getSheetId(),
        name: sheet.getSheetName(),
      })) ?? []
    const sheetNames = new Map(sheets.map((sheet) => [sheet.id, sheet.name]))
    const names = univerDefinedNames(univerRef.current).map((defined) => {
      const localSheetId = defined.getLocalSheetId()
      const scoped = localSheetId !== undefined && localSheetId !== 'AllDefaultWorkbook'
      return {
        name: defined.getName(),
        ref: defined.getFormulaOrRefString(),
        scopeSheetId: scoped ? localSheetId : null,
        scopeLabel: scoped ? (sheetNames.get(localSheetId) ?? localSheetId) : t('appScopeWorkbook'),
      }
    })
    return { names, sheets }
  }

  function handleDefinedNameAction(action: DefinedNameAction): string | null {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!workbook || !lazyWorkbookRef.current) {
      return t('appNamesNeedFile')
    }
    try {
      if (action.kind === 'add') {
        const wb = workbook as unknown as {
          newDefinedNameBuilder(): {
            load(param: Record<string, unknown>): { build(): unknown }
          }
          insertDefinedNameBuilder(param: unknown): void
        }
        wb.insertDefinedNameBuilder(
          wb
            .newDefinedNameBuilder()
            .load({
              name: action.name,
              formulaOrRefString: action.ref.replace(/^=/, ''),
              localSheetId: action.sheetId ?? 'AllDefaultWorkbook',
            })
            .build(),
        )
      } else {
        const target = univerDefinedNames(runtime).find((defined) => {
          const localSheetId = defined.getLocalSheetId()
          const scoped = localSheetId !== undefined && localSheetId !== 'AllDefaultWorkbook'
          const scopeSheetId = scoped ? localSheetId : null
          const originalName = action.kind === 'update' ? action.originalName : action.name
          return defined.getName() === originalName && scopeSheetId === action.scopeSheetId
        })
        if (!target) return t('appNameGone')
        if (action.kind === 'remove') {
          target.delete()
        } else {
          if (action.name !== action.originalName) target.setName(action.name)
          target.setRef(action.ref.replace(/^=/, ''))
        }
      }
    } catch (error: unknown) {
      return error instanceof Error ? error.message : t('appNameApplyFailed')
    }
    setMessage(t('appNamesUpdated'))
    return null
  }

  /// Effective protection of the active sheet: journal override, else file
  /// state; null while unknown (still indexing) or in the demo workbook.
  function sheetProtectionEcho(): boolean | null {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return null
    const journaled = state.editJournal.sheetProtection.get(sheetId)
    if (journaled !== undefined) return journaled
    const file = state.sheetProtections.get(sheetId)
    if (file) return file.protected
    return state.editJournal.sheets.added.has(sheetId) ? false : null
  }
}
