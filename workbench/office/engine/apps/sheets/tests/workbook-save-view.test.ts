import { CommandType, ICommandService, LocaleType, Univer, type IWorkbookData } from '@univerjs/core'
import { FUniver } from '@univerjs/core/lib/facade'
import { SetSelectionsOperation, SheetsSelectionsService, UniverSheetsPlugin } from '@univerjs/sheets'
import { FWorksheet } from '@univerjs/sheets/facade'
import { SetScrollOperation, SetZoomRatioOperation } from '@univerjs/sheets-ui'
import type {} from '@univerjs/sheets-ui/facade'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEditJournal, recordSetRangeValues } from '../src/renderer/edit-journal'
import { handleSave, type SaveContext } from '../src/renderer/save-actions'
import {
  captureWorkbookSaveView, restoreWorkbookSaveView, type WorkbookSaveView,
} from '../src/renderer/workbook-save-view'
import type { LazyWorkbookState } from '../src/renderer/univer-state'
import { createRestartLazyState } from '../src/renderer/restart-hydration'
import { preloadEntireWorkbook } from '../src/renderer/univer-sync'
import type { WorkbookFile, WorkbookRangeResult } from '../src/shared/desktop-api'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(FWorksheet.prototype, 'getZoom')
  Reflect.deleteProperty(FWorksheet.prototype, 'getScrollState')
})

function fixture() {
  const univer = new Univer({ locale: LocaleType.EN_US, locales: { [LocaleType.EN_US]: {} } })
  univer.registerPlugin(UniverSheetsPlugin)
  const runtime = { univer, univerAPI: FUniver.newAPI(univer) }
  const commands = univer.__getInjector().get(ICommandService)
  const scrolls = new Map<string, WorkbookSaveView['scroll']>()
  let sequence = 0
  let workbook = runtime.univerAPI.createWorkbook(data())
  function data(hidden = false, removed = false): Partial<IWorkbookData> {
    const ids = removed ? ['summary', 'sources'] : ['summary', 'details', 'sources']
    return { id: `view-${sequence++}`, name: 'Test', sheetOrder: ids, sheets: Object.fromEntries(ids.map((id) => [id, {
      id, name: id, rowCount: 1000, columnCount: 30, cellData: {},
      hidden: id === 'details' && hidden ? 1 : 0,
      freeze: { xSplit: 1, ySplit: 2, startRow: 2, startColumn: 1 },
    }])) }
  }
  const key = (sheetId: string) => `${workbook.getId()}/${sheetId}`
  const zero = { sheetViewStartRow: 0, sheetViewStartColumn: 0, offsetX: 0, offsetY: 0 }
  Object.defineProperty(FWorksheet.prototype, 'getZoom', { configurable: true,
    value(this: FWorksheet) { return this.getSheet().getZoomRatio() },
  })
  Object.defineProperty(FWorksheet.prototype, 'getScrollState', { configurable: true,
    value(this: FWorksheet) { return { ...(scrolls.get(key(this.getSheetId())) ?? zero) } },
  })
  // The workbook, facade, selection service and selection operation are real.
  // These two renderer ports stand in for canvas controllers in the Node test.
  // Final pixel/scroll verification uses the actual Cata GUI separately.
  commands.registerCommand({
    id: SetZoomRatioOperation.id, type: CommandType.OPERATION,
    handler: (_accessor, params: { subUnitId: string; zoomRatio: number }) => {
      const sheet = workbook.getSheetBySheetId(params.subUnitId)
      if (!sheet) return false
      sheet.getSheet().getConfig().zoomRatio = params.zoomRatio
      return true
    },
  })
  commands.registerCommand({
    id: SetScrollOperation.id, type: CommandType.OPERATION,
    handler: (_accessor, params: WorkbookSaveView['scroll'] & { sheetId: string }) => {
      scrolls.set(key(params.sheetId), { sheetViewStartRow: params.sheetViewStartRow,
        sheetViewStartColumn: params.sheetViewStartColumn, offsetX: params.offsetX, offsetY: params.offsetY })
      return true
    },
  })
  function navigate(row = 79, zoom = 0.6) {
    const sheet = workbook.getSheetBySheetId('details')!
    workbook.setActiveSheet(sheet)
    commands.syncExecuteCommand(SetZoomRatioOperation.id, { subUnitId: 'details', zoomRatio: zoom })
    commands.syncExecuteCommand(SetZoomRatioOperation.id, { subUnitId: 'summary', zoomRatio: 0.8 })
    commands.syncExecuteCommand(SetSelectionsOperation.id, {
      unitId: workbook.getId(), subUnitId: 'details', reveal: false,
      selections: [
        { range: { unitId: workbook.getId(), sheetId: 'details', startRow: row, endRow: row + 1, startColumn: 1, endColumn: 2 }, primary: null, style: null },
        { range: { unitId: workbook.getId(), sheetId: 'details', startRow: row + 3, endRow: row + 3, startColumn: 4, endColumn: 4 }, primary: { startRow: row + 3, endRow: row + 3, startColumn: 4, endColumn: 4, actualRow: row + 3, actualColumn: 4, isMerged: false, isMergedMainCell: false }, style: null },
      ],
    })
    commands.syncExecuteCommand(SetScrollOperation.id, {
      sheetId: 'details', sheetViewStartRow: row - 5, sheetViewStartColumn: 2, offsetX: 3.25, offsetY: 7.5,
    })
  }
  return { runtime, commands, navigate,
    workbook: () => workbook,
    replace(hidden = false, removed = false) {
      runtime.univerAPI.disposeUnit(workbook.getId())
      workbook = runtime.univerAPI.createWorkbook(data(hidden, removed))
    },
    state() {
      const sheet = workbook.getActiveSheet()!
      return { sheet: sheet.getSheetId(), zoom: sheet.getZoom(), scroll: sheet.getScrollState(),
        selections: structuredClone(univer.__getInjector().get(SheetsSelectionsService).getCurrentSelections()) }
    },
    dispose() { univer.dispose() },
  }
}

describe('view preservation across a same-file save reload', () => {
  it('restores the active sheet, all sheet zooms, multiple ranges and precise frozen-pane scroll offsets', () => {
    const f = fixture()
    try {
      f.navigate()
      const before = f.state()
      const captured = captureWorkbookSaveView(f.runtime, { preserveView: true })!
      f.replace()
      expect(f.state().zoom).toBe(1)
      expect(restoreWorkbookSaveView(f.runtime, captured)?.restored).toBe(true)
      expect(f.state()).toEqual(reboundView(before, f.workbook().getId()))
      expect(f.workbook().getSheetBySheetId('summary')!.getZoom()).toBe(0.8)
    } finally { f.dispose() }
  })

  it('does not inherit the previous view for an ordinary new-file open, even with a pending saved view', () => {
    const f = fixture()
    try {
      f.navigate()
      const pending = captureWorkbookSaveView(f.runtime, { preserveView: true })!
      expect(captureWorkbookSaveView(f.runtime, undefined, pending)).toBeNull()
      f.replace()
      expect(f.state().zoom).toBe(1)
      expect(f.state().scroll.sheetViewStartRow).toBe(0)
    } finally { f.dispose() }
  })

  it.each(['hidden', 'removed'])('uses a visible fallback when the selected sheet is %s', (reason) => {
    const f = fixture()
    try {
      f.navigate()
      const captured = captureWorkbookSaveView(f.runtime, { preserveView: true })!
      f.replace(reason === 'hidden', reason === 'removed')
      const restored = restoreWorkbookSaveView(f.runtime, captured)!
      expect(restored.restored).toBe(false)
      expect(restored.worksheet.isSheetHidden()).toBe(false)
      expect(f.state().sheet).not.toBe('details')
      expect(f.state().scroll.sheetViewStartRow).toBe(0)
    } finally { f.dispose() }
  })

  it('carries an unapplied first-phase view through phase two, then captures later user navigation freshly', () => {
    const f = fixture()
    try {
      f.navigate()
      const before = f.state()
      const first = captureWorkbookSaveView(f.runtime, { preserveView: true })!
      f.replace()
      const second = captureWorkbookSaveView(f.runtime, { preserveView: true }, first)!
      f.replace()
      expect(restoreWorkbookSaveView(f.runtime, second)?.restored).toBe(true)
      expect(f.state()).toEqual(reboundView(before, f.workbook().getId()))
      f.navigate(199, 0.75)
      const latest = captureWorkbookSaveView(f.runtime, { preserveView: true }, null)!
      expect(latest.scroll.sheetViewStartRow).toBe(194)
      expect(latest.zoomBySheet.get('details')).toBe(0.75)
    } finally { f.dispose() }
  })

  it.each([false, true])('captures navigation after the save response, including a quiet recovery save (quiet=%s)', async (quiet) => {
    const f = fixture()
    try {
      f.navigate()
      const journal = createEditJournal()
      recordSetRangeValues(journal, 'details', { 0: { 0: { v: 'edit' } } })
      const state = { file: { sessionId: '11111111-1111-4111-8111-111111111111' },
        editJournal: journal, formulaMode: false, recalc: { overlay: new Map() },
      } as unknown as LazyWorkbookState
      let resolveSave!: (value: never) => void
      const save = vi.fn(() => new Promise<never>((resolve) => { resolveSave = resolve }))
      const ctx: SaveContext = {
        univerRef: { current: f.runtime }, lazyWorkbookRef: { current: state },
        setMessage: vi.fn(), setPendingReload: vi.fn(), saveWorkbookEdits: save,
        openLazyWorkbook: (_file, _replay, options) => {
          const view = captureWorkbookSaveView(f.runtime, options)!
          f.replace()
          restoreWorkbookSaveView(f.runtime, view)
          return state
        },
      }
      // Workbench intentionally translates its recovery tick to a normal save.
      const pending = handleSave(ctx, 'save', quiet)
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
      f.navigate(159, 0.7)
      const latest = f.state()
      resolveSave({ status: 'success', file: { name: 'same.xlsx', entryCount: 1 }, touchedEntries: [] } as never)
      await pending
      expect(f.state()).toEqual(reboundView(latest, f.workbook().getId()))
    } finally { f.dispose() }
  })
})

function reboundView(view: ReturnType<ReturnType<typeof fixture>['state']>, unitId: string) {
  return { ...view, selections: view.selections.map((selection) => ({ ...selection,
    range: { ...selection.range, unitId, sheetId: view.sheet },
  })) }
}

function hydrationFile(): WorkbookFile {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111', name: 'view.xlsx',
    sha256: 'a'.repeat(64), entryCount: 1, styles: [], dxfStyles: [], visuals: [], definedNames: [], readOnly: false,
    sheets: ['summary', 'details', 'sources'].map((id) => ({
      id, name: id, rowCount: 100, columnCount: 6, columnWidths: [],
      defaultRowHeight: null, defaultColumnWidth: null, freeze: null, hidden: false,
      tabColor: null, showGridLines: true, tables: [], comments: [], pivotRanges: [], pivotTables: [], sparklines: [],
    })),
  }
}

function hydratedRange(): WorkbookRangeResult {
  return { cells: [{ row: 19, column: 1, value: 'Merged source heading' }], rows: [],
    merges: [{ startRow: 19, endRow: 19, startColumn: 1, endColumn: 2 }],
    hyperlinks: [], conditionalRules: [], dataValidations: [], autoFilter: null,
    sheetProtection: null, indexedThroughRow: 99, indexingComplete: true,
  }
}

describe('save restoration followed by real workbook hydration', () => {
  it.each([['merges', false], ['merges', true], ['hidden rows', false], ['hidden rows', true]] as const)('keeps the latest view while later sheets load %s (navigate during load=%s)', async (metadata, navigateDuringLoad) => {
    const f = fixture()
    try {
      f.navigate()
      const captured = captureWorkbookSaveView(f.runtime, { preserveView: true })!
      f.replace()
      restoreWorkbookSaveView(f.runtime, captured)
      const state = createRestartLazyState(hydrationFile(), createEditJournal(), 1)
      let finishSourceRead!: (range: WorkbookRangeResult) => void
      const result = metadata === 'merges' ? hydratedRange() : { ...hydratedRange(), merges: [], rows: [{ row: 19, height: 24, hidden: true }] }
      const sourceRead = new Promise<WorkbookRangeResult>((resolve) => { finishSourceRead = resolve })
      const read = vi.fn(async ({ sheetId }: { sheetId: string }) => sheetId === 'sources' ? sourceRead : result)
      vi.stubGlobal('window', { desktopApi: { readWorkbookRange: read } })
      const selectedSheets: string[] = []
      const listener = f.commands.onCommandExecuted((command) => {
        if (command.id === SetSelectionsOperation.id) selectedSheets.push((command.params as { subUnitId: string }).subUnitId)
      })
      const preload = preloadEntireWorkbook(f.runtime, { current: state }, vi.fn())
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3))
      if (navigateDuringLoad) f.navigate(299, 0.75)
      const latest = f.state()
      selectedSheets.length = 0
      finishSourceRead(result)
      await preload
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(state.flags.preloadComplete).toBe(true)
      expect(f.workbook().getSheetBySheetId('sources')!.getSheet().getMergeData()).toMatchObject(result.merges)
      if (metadata === 'hidden rows') {
        expect(f.workbook().getSheetBySheetId('sources')!.getSheet().getRowVisible(19)).toBe(false)
        expect(f.workbook().getSheetBySheetId('sources')!.getSheet().getRowHeight(19)).toBe(32)
      }
      expect(f.workbook().getSheetBySheetId('sources')!.getRange('B20').getValue()).toBe('Merged source heading')
      expect(selectedSheets).toEqual([])
      expect(f.state()).toEqual(latest)
      expect(f.state().sheet).toBe('details')
      expect(f.state().selections.every((selection) => selection.range.unitId === f.workbook().getId())).toBe(true)
      listener.dispose()
    } finally { f.dispose() }
  })
})


describe('file merge hydration bounds', () => {
  it('keeps valid merges, skips duplicate/overlapping/invalid ranges and is idempotent across partial passes', async () => {
    const f = fixture()
    try {
      f.navigate()
      const before = f.state()
      const valid = hydratedRange().merges[0]!
      const another = { startRow: 5, endRow: 5, startColumn: 0, endColumn: 1 }
      const result = { ...hydratedRange(), merges: [valid, valid, another,
        { ...valid, startColumn: 2, endColumn: 3 },
        { ...valid, startRow: -1 }, { ...valid, startRow: 19.5 },
        { ...valid, startRow: 20 }, { ...valid, endRow: 1000 },
        { ...valid, endColumn: 30 },
      ] }
      vi.stubGlobal('window', { desktopApi: { readWorkbookRange: vi.fn().mockResolvedValue(result) } })
      const state = createRestartLazyState(hydrationFile(), createEditJournal(), 1)
      await preloadEntireWorkbook(f.runtime, { current: state }, vi.fn())
      await preloadEntireWorkbook(f.runtime, { current: state }, vi.fn())
      for (const sheet of f.workbook().getSheets()) expect(sheet.getSheet().getMergeData()).toEqual([valid, another])
      expect(f.state()).toEqual(before)
    } finally { f.dispose() }
  })
})
