import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { CellValueType, ICommandService, LocaleType, Univer, UniverInstanceType, type IWorkbookData, type Workbook } from '@univerjs/core'
import { UniverFormulaEnginePlugin, ValueNodeFactory } from '@univerjs/engine-formula'
import { SetRangeValuesMutation, UniverSheetsPlugin } from '@univerjs/sheets'
import { describe, expect, it, vi } from 'vitest'

import { installFormulaNumericLiteralFix } from '../src/renderer/formula-numeric-literal'
import type { UniverRuntime } from '../src/renderer/univer-state'

// Use the exact formula plugin already bundled by the product preset, with
// the same ESM module identity as the renderer. No DOM or fake evaluator.
const resolvePreset = createRequire(createRequire(import.meta.url).resolve('@univerjs/preset-sheets-core'))
const formulaPluginPath = resolvePreset.resolve('@univerjs/sheets-formula').replace('/lib/cjs/', '/lib/es/')
const { UniverSheetsFormulaPlugin } = await import(pathToFileURL(formulaPluginPath).href)

function engine() {
  const univer = new Univer({ locale: LocaleType.EN_US })
  univer.registerPlugin(UniverSheetsPlugin)
  univer.registerPlugin(UniverFormulaEnginePlugin)
  univer.registerPlugin(UniverSheetsFormulaPlugin)
  const fix = installFormulaNumericLiteralFix({ univer } as UniverRuntime)
  return { univer, dispose() { fix.dispose(); univer.dispose() } }
}

describe('formula numeric literals in the real Univer engine', () => {
  it('changes financial checks to failure after a cross-sheet input edit', async () => {
    const instance = engine()
    try {
      const formula = '=IF(ABS(Calc!B4-Inputs!B6)<0.000000001,"通过","失败")'
      const book = instance.univer.createUnit<IWorkbookData, Workbook>(UniverInstanceType.UNIVER_SHEET, {
        id: 'financial', name: 'Financial', sheetOrder: ['inputs', 'calc', 'checks'],
        sheets: {
          inputs: { id: 'inputs', name: 'Inputs', rowCount: 30, columnCount: 5, cellData: {
            3: { 1: { v: 100 } }, 4: { 1: { v: 0.12 } }, 5: { 1: { v: 12 } },
          } },
          calc: { id: 'calc', name: 'Calc', rowCount: 30, columnCount: 5, cellData: {
            3: { 1: { f: '=Inputs!B4*Inputs!B5' } },
          } },
          checks: { id: 'checks', name: 'Checks', rowCount: 30, columnCount: 5, cellData: {
            3: { 1: { f: formula } }, 15: { 1: { f: '=IF(COUNTIF(B4:B15,"失败*")=0,"通过","失败")' } },
          } },
        },
      })
      const checks = book.getSheetBySheetId('checks')!
      await vi.waitFor(() => expect(checks.getCellRaw(3, 1)?.v).toBe('通过'))
      await instance.univer.__getInjector().get(ICommandService).executeCommand(SetRangeValuesMutation.id, {
        unitId: 'financial', subUnitId: 'inputs', cellValue: { 4: { 1: { v: 0.2 } } },
      })
      await vi.waitFor(() => {
        expect(book.getSheetBySheetId('calc')!.getCellRaw(3, 1)?.v).toBe(20)
        expect(checks.getCellRaw(3, 1)?.v).toBe('失败')
        expect(checks.getCellRaw(15, 1)?.v).toBe('失败')
      })
      expect(book.getSheetBySheetId('inputs')!.getCellRaw(5, 1)?.v).toBe(12)
      expect(checks.getCellRaw(3, 1)?.f).toBe(formula)
    } finally { instance.dispose() }
  })

  it('preserves numeric literals, quoted text, percentage operators and formulas', async () => {
    const instance = engine()
    const cases = [
      ['=0.000000001', 1e-9, CellValueType.NUMBER],
      ['=8<0.000000001', 0, CellValueType.BOOLEAN],
      ['=1E-9=0.000000001', 1, CellValueType.BOOLEAN],
      ['=1.0=1', 1, CellValueType.BOOLEAN],
      ['=.5', 0.5, CellValueType.NUMBER],
      ['=-0.000000001', -1e-9, CellValueType.NUMBER],
      ['=20%', 0.2, CellValueType.NUMBER],
      ['="0.000000001"', '0.000000001', CellValueType.STRING],
      ['="007"', '007', CellValueType.STRING],
      ['=8<"0.000000001"', 1, CellValueType.BOOLEAN],
    ] as const
    try {
      const book = instance.univer.createUnit<IWorkbookData, Workbook>(UniverInstanceType.UNIVER_SHEET, {
        id: 'literals', name: 'Literals', sheetOrder: ['data'], sheets: {
          data: { id: 'data', name: 'Data', rowCount: 30, columnCount: 5,
            cellData: Object.fromEntries(cases.map(([f], row) => [row, { 0: { f } }])) },
        },
      })
      await vi.waitFor(() => cases.forEach(([f, v, t], row) => {
        expect(book.getSheetBySheetId('data')!.getCellRaw(row, 0)).toMatchObject({ f, v, t })
      }))
    } finally { instance.dispose() }
  })

  it('does not alter text/empty tokens or another runtime factory', () => {
    const instance = engine()
    try {
      const factory = instance.univer.__getInjector().get(ValueNodeFactory)
      for (const token of ['"007"', '"0.000000001"', '""', ' ', 'TRUE', '#N/A', '{1,2}']) {
        const node = factory.create(token)
        expect(Object.hasOwn(node, 'execute')).toBe(false)
      }
      const independent = new ValueNodeFactory()
      expect(Object.hasOwn(independent.create('0.000000001'), 'execute')).toBe(false)
    } finally { instance.dispose() }
  })
})
