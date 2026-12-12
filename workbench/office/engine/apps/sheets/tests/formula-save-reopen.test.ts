import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { CellValueType, ICommandService, LocaleType, Univer, UniverInstanceType, type IWorkbookData, type Workbook } from '@univerjs/core'
import { FUniver } from '@univerjs/core/lib/facade'
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula'
import '@univerjs/engine-formula/facade'
import { SetRangeValuesMutation, UniverSheetsPlugin } from '@univerjs/sheets'
import '@univerjs/sheets/facade'
import JSZip from 'jszip'
import { describe, expect, it, vi } from 'vitest'
import { applyCellEditsToXlsx, readBasicWorkbook } from '../src/gateway/xlsx-gateway'
import { createEditJournal, recordSetRangeValues } from '../src/renderer/edit-journal'
import { installFormulaNumericLiteralFix } from '../src/renderer/formula-numeric-literal'
import { collectFormulaSaveValues } from '../src/renderer/formula-save-values'
import { handleSave, type SaveContext } from '../src/renderer/save-actions'
import type { LazyWorkbookState, UniverRuntime } from '../src/renderer/univer-state'
import { MAX_SAVE_FORMULA_VALUES, workbookSaveRequestSchema, type WorkbookSaveRequest } from '../src/shared/desktop-api'
import { buildSheetsFixture } from './fixture-builder'

const resolvePreset = createRequire(createRequire(import.meta.url).resolve('@univerjs/preset-sheets-core'))
const formulaPluginPath = resolvePreset.resolve('@univerjs/sheets-formula').replace('/lib/cjs/', '/lib/es/')
const { UniverSheetsFormulaPlugin } = await import(pathToFileURL(formulaPluginPath).href)
await import(pathToFileURL(formulaPluginPath.replace('/index.js', '/facade.js')).href)

async function fixture() {
  const zip = await JSZip.loadAsync(await buildSheetsFixture())
  zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">
    <c r="A1"><v>0.95</v></c><c r="B1"><f>$A$1</f><v>0.95</v></c>
    <c r="C1" t="str"><f>IF(0.92&gt;=B1,"达标","未达标")</f><v>未达标</v></c>
    <c r="D1" t="b"><f>0.92&gt;=B1</f><v>0</v></c>
    <c r="E1" t="str"><f>""</f><v></v></c><c r="F1" t="str"><f>"007"</f><v>007</v></c>
  </row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet2.xml', `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1001">
    <c r="A1001"><f>Data!B1*2</f><v>1.9</v></c>
    <c r="B1001" t="str"><f>IF(Data!D1,"ready","pending")</f><v>pending</v></c>
  </row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet3.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>')
  const source = await zip.generateAsync({ type: 'nodebuffer' })
  const univer = new Univer({ locale: LocaleType.EN_US })
  univer.registerPlugin(UniverSheetsPlugin)
  univer.registerPlugin(UniverFormulaEnginePlugin)
  univer.registerPlugin(UniverSheetsFormulaPlugin)
  const runtime = { univer, univerAPI: FUniver.newAPI(univer) }
  const fix = installFormulaNumericLiteralFix(runtime)
  const book = univer.createUnit<IWorkbookData, Workbook>(UniverInstanceType.UNIVER_SHEET, {
    id: 'save-reopen', name: 'Save reopen', sheetOrder: ['sheet-1', 'sheet-2', 'sheet-3'],
    sheets: {
      'sheet-1': { id: 'sheet-1', name: 'Data', rowCount: 30, columnCount: 10, cellData: {
        0: { 0: { v: 0.95 }, 1: { f: '=$A$1' }, 2: { f: '=IF(0.92>=B1,"达标","未达标")' },
          3: { f: '=0.92>=B1' }, 4: { f: '=""' }, 5: { f: '="007"' } },
      } },
      'sheet-2': { id: 'sheet-2', name: 'Other', rowCount: 1010, columnCount: 10, cellData: {
        1000: { 0: { f: '=Data!B1*2' }, 1: { f: '=IF(Data!D1,"ready","pending")' } },
      } },
      'sheet-3': { id: 'sheet-3', name: 'My Sheet', rowCount: 30, columnCount: 10, cellData: {} },
    },
  })
  await vi.waitFor(() => expect(book.getSheetBySheetId('sheet-2')!.getCellRaw(1000, 0)?.v).toBe(1.9))
  const journal = createEditJournal()
  const state = {
    file: { sessionId: '11111111-1111-4111-8111-111111111111', sheets: [
      { id: 'sheet-1', name: 'Data' }, { id: 'sheet-2', name: 'Other' }, { id: 'sheet-3', name: 'My Sheet' },
    ] },
    editJournal: journal, formulaMode: true, flags: { preloadComplete: true },
    loadedRanges: new Map([['sheet-1', { startRow: 0, endRow: 10, startColumn: 0, endColumn: 5 }]]),
    closure: { status: 'idle', pinned: new Map() }, recalc: { overlay: new Map() },
  } as unknown as LazyWorkbookState
  const requests: WorkbookSaveRequest[] = []
  let saved: Buffer | undefined
  const ctx: SaveContext = {
    univerRef: { current: runtime }, lazyWorkbookRef: { current: state },
    setMessage: vi.fn(), setPendingReload: vi.fn(), openLazyWorkbook: vi.fn(),
    saveWorkbookEdits: async (request) => {
      requests.push(request)
      const values = state.file.sheets.map((sheet) => ({ sheetName: sheet.name,
        cells: request.formulaValues.filter((cell) => cell.sheetId === sheet.id),
      }))
      saved = (await applyCellEditsToXlsx(source,
        request.edits.map((edit) => ({
          sheetName: state.file.sheets.find((sheet) => sheet.id === edit.sheetId)!.name,
          row: edit.row, column: edit.column, writeValue: edit.writeValue,
          cell: { value: edit.value, formula: edit.formula },
        })),
        [], [], undefined, [], [], [], [], [], null, [], [], values,
      )).buffer
      return { status: 'canceled' }
    },
  }
  return { source, runtime, book, state, ctx, requests, saved: () => saved!,
    async edit() {
      recordSetRangeValues(journal, 'sheet-1', { 0: { 0: { v: 0.9 } } })
      await univer.__getInjector().get(ICommandService).executeCommand(SetRangeValuesMutation.id, {
        unitId: book.getUnitId(), subUnitId: 'sheet-1', cellValue: { 0: { 0: { v: 0.9 } } },
      })
    },
    dispose() { fix.dispose(); univer.dispose() },
  }
}

describe('save and reopen live formula results', () => {
  it('saves settled raw results for direct, cross-sheet, boolean/text and off-viewport formulas', async () => {
    const f = await fixture()
    try {
      await f.edit()
      // A real user can save before the debounced engine applies its result.
      await handleSave(f.ctx, 'save', true)
      const reopened = await readBasicWorkbook(f.saved())
      const data = reopened.snapshot.sheets.find((s) => s.name === 'Data')!
      const other = reopened.snapshot.sheets.find((s) => s.name === 'Other')!
      expect(data.cells.A1?.value).toBe(0.9)
      expect(data.cells.B1).toMatchObject({ formula: '=$A$1', formulaCachedValue: 0.9 })
      expect(data.cells.C1?.formulaCachedValue).toBe('达标')
      expect(data.cells.D1?.formulaCachedValue).toBe(true)
      expect(data.cells.E1?.formulaCachedValue).toBe('')
      expect(data.cells.F1?.formulaCachedValue).toBe('007')
      expect(other.cells.A1001?.formulaCachedValue).toBe(1.8)
      expect(other.cells.B1001?.formulaCachedValue).toBe('ready')
      expect(f.requests[0]?.formulaValues).toHaveLength(7)
      expect(f.requests[0]?.formulaValues.some((c) => c.row === 0 && c.column === 0)).toBe(false)
      expect(f.book.getSheetBySheetId('sheet-1')!.getCellRaw(0, 3)?.t).toBe(CellValueType.BOOLEAN)
    } finally { f.dispose() }
  })

  it('does not wait on a clean save, and settles when the existing calculation already finished', async () => {
    const f = await fixture()
    try {
      const getFormula = vi.spyOn(f.runtime.univerAPI, 'getFormula')
      await handleSave(f.ctx, 'save', true)
      expect(getFormula).not.toHaveBeenCalled()
      expect(f.requests).toHaveLength(0)
      await f.edit()
      await vi.waitFor(() => expect(f.book.getSheetBySheetId('sheet-1')!.getCellRaw(0, 2)?.v).toBe('达标'))
      await handleSave(f.ctx, 'save', true)
      expect(f.requests).toHaveLength(1)
      expect(f.requests[0]?.formulaValues).toContainEqual({ sheetId: 'sheet-1', row: 0, column: 1, value: 0.9 })
    } finally { f.dispose() }
  })

  it('keeps an edited literal out of formula caches and retains the same payload for recovery', async () => {
    const f = await fixture()
    try {
      await f.edit()
      const replacement = { 0: { 5: { v: 'literal', f: null } } }
      recordSetRangeValues(f.state.editJournal, 'sheet-1', replacement)
      await f.runtime.univer.__getInjector().get(ICommandService).executeCommand(SetRangeValuesMutation.id, {
        unitId: f.book.getUnitId(), subUnitId: 'sheet-1', cellValue: replacement,
      })
      await handleSave(f.ctx, 'save', true)
      const reopened = await readBasicWorkbook(f.saved())
      expect(reopened.snapshot.sheets.find((s) => s.name === 'Data')?.cells.F1).toMatchObject({ value: 'literal' })
      expect(f.requests[0]?.formulaValues).toHaveLength(6)
      const recovery = vi.fn().mockResolvedValue({ ok: true })
      const previousWindow = globalThis.window
      try {
        ;(globalThis as unknown as { window: unknown }).window = { desktopApi: { writeWorkbookRecovery: recovery } }
        await handleSave(f.ctx, 'recovery')
        expect(recovery.mock.calls[0]?.[0].formulaValues).toEqual(f.requests[0]?.formulaValues)
      } finally { (globalThis as unknown as { window: unknown }).window = previousWindow }
    } finally { f.dispose() }
  })

  it('does not save if calculation fails or the workbook changes during the wait', async () => {
    const f = await fixture()
    try {
      await f.edit()
      const api = f.runtime.univerAPI.getFormula()
      vi.spyOn(f.runtime.univerAPI, 'getFormula').mockReturnValue(api)
      const wait = vi.spyOn(api, 'onCalculationResultApplied').mockRejectedValueOnce(new Error('Calculation did not finish'))
      await handleSave(f.ctx, 'save', true)
      expect(f.requests).toHaveLength(0)
      expect(f.state.editJournal.cells.size).toBe(1)
      wait.mockImplementationOnce(async () => {
        (f.ctx.lazyWorkbookRef as { current: LazyWorkbookState | null }).current = null
      })
      await handleSave(f.ctx, 'save', true)
      expect(f.requests).toHaveLength(0)
    } finally { f.dispose() }
  })

  it('preserves the streaming fallback and rejects a formula set beyond the explicit budget', async () => {
    const f = await fixture()
    try {
      await f.edit()
      const state = { ...f.state, formulaMode: false }
      const overlay = new Map<string, { v: number }>()
      state.recalc.overlay.set('sheet-2', overlay)
      for (let row = 0; row < MAX_SAVE_FORMULA_VALUES; row++) overlay.set(`${row}:0`, { v: row })
      const values = await collectFormulaSaveValues(null, state)
      expect(values).toHaveLength(MAX_SAVE_FORMULA_VALUES)
      expect(workbookSaveRequestSchema.shape.formulaValues.safeParse(values).success).toBe(true)
      overlay.set(`${MAX_SAVE_FORMULA_VALUES}:0`, { v: 1 })
      await expect(collectFormulaSaveValues(null, state)).rejects.toThrow()
      expect(workbookSaveRequestSchema.shape.formulaValues.safeParse([...values, values[0]!]).success).toBe(false)
    } finally { f.dispose() }
  })
})
