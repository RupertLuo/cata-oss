import { describe, expect, it, vi } from 'vitest'
import { selectSourceCell } from '../src/renderer/source-preview'
import type { ActiveWorkbook } from '../src/renderer/univer-state'

function fixture() {
  const makeSheet = (name: string) => ({ getSheetName: () => name, isSheetHidden: () => false, getMaxRows: () => 200, getMaxColumns: () => 30, getRange: vi.fn((...range: number[]) => ({ coordinates: range, highlight: vi.fn(() => ({ dispose: vi.fn() })) })), setActiveRange: vi.fn(), scrollToCell: vi.fn() })
  const sheets = [makeSheet('Summary'), makeSheet('Sources')]
  const workbook = { getSheets: () => sheets, setActiveSheet: vi.fn() }
  return { sheets, workbook, select: (anchor: Parameters<typeof selectSourceCell>[1]) => selectSourceCell(workbook as unknown as ActiveWorkbook, anchor) }
}
describe('Office source location', () => {
  it('selects the original sheet and cell without rewriting cell data', () => {
    const f = fixture()
    expect(f.select({ sheet: 'Sources', row: 10, column: 4 })?.worksheet).toBe(f.sheets[1])
    expect(f.workbook.setActiveSheet).toHaveBeenCalledWith(f.sheets[1])
    expect(f.sheets[1]!.setActiveRange).toHaveBeenCalledWith(expect.objectContaining({ coordinates: [9, 3, 1, 1] }))
    expect(f.sheets[1]!.scrollToCell).toHaveBeenCalledWith(9, 3)
  })
  it('never guesses an ambiguous sheet or selects outside its bounds', () => {
    const f = fixture()
    expect(() => f.select({ row: 10 })).toThrow('未猜测')
    expect(() => f.select({ sheet: 'Sources', row: 201 })).toThrow('超出')
    expect(f.workbook.setActiveSheet).not.toHaveBeenCalled()
  })
})
