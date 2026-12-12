import { expect, it, vi } from 'vitest'
import { hydrateSourceRange } from '../src/renderer/source-hydration'
import type { UniverRuntime, UniverWorksheet } from '../src/renderer/univer-state'

it('loads and evicts only the bounded source range without enabling editing', () => {
  const syncExecuteCommand = vi.fn(() => true)
  const runtime = { univerAPI: { syncExecuteCommand, getActiveWorkbook: () => ({ getId: () => 'book' }) } } as unknown as UniverRuntime
  const worksheet = { getSheetId: () => 'source' } as UniverWorksheet
  const range = { startRow: 7, endRow: 7, startColumn: 2, endColumn: 3 }
  hydrateSourceRange(runtime, worksheet, range, [[{ v: '007', t: 1 }, { v: 36 }]])
  expect(syncExecuteCommand).toHaveBeenLastCalledWith('sheet.mutation.set-range-values', {
    unitId: 'book', subUnitId: 'source', cellValue: { 7: { 2: { v: '007', t: 1 }, 3: { v: 36 } } },
  })
  hydrateSourceRange(runtime, worksheet, range, null)
  expect(syncExecuteCommand).toHaveBeenLastCalledWith('sheet.mutation.set-range-values', {
    unitId: 'book', subUnitId: 'source', cellValue: { 7: { 2: null, 3: null } },
  })
  syncExecuteCommand.mockReturnValue(false)
  expect(() => hydrateSourceRange(runtime, worksheet, range, null)).toThrow('Unable to load')
})
