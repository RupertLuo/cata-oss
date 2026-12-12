import { afterEach, describe, expect, it, vi } from 'vitest'

import { createEditJournal } from '../src/renderer/edit-journal'
import { t } from '../src/renderer/i18n/locale'
import { createRestartLazyState } from '../src/renderer/restart-hydration'
import { loadVisibleRange, preloadEntireWorkbook } from '../src/renderer/univer-sync'
import type { UniverRuntime, UniverWorksheet } from '../src/renderer/univer-state'
import type { WorkbookFile, WorkbookRangeResult } from '../src/shared/desktop-api'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function fixture() {
  vi.useFakeTimers()
  const file: WorkbookFile = {
    sessionId: '11111111-1111-4111-8111-111111111111',
    name: 'model.xlsx',
    path: 'model.xlsx',
    sha256: 'a'.repeat(64),
    entryCount: 1,
    styles: [],
    dxfStyles: [],
    visuals: [],
    definedNames: [],
    readOnly: false,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Inputs',
        rowCount: 10,
        columnCount: 2,
        columnWidths: [],
        defaultRowHeight: null,
        defaultColumnWidth: null,
        freeze: null,
        hidden: false,
        tabColor: null,
        showGridLines: true,
        tables: [],
        comments: [],
        pivotRanges: [],
        pivotTables: [],
        sparklines: [],
      },
    ],
  }
  const state = createRestartLazyState(file, createEditJournal(), 1)
  const stateRef = { current: state }
  const setValues = vi.fn()
  const worksheet = {
    getSheetId: () => 'sheet-1',
    getVisibleRange: () => null,
    getRange: () => ({ setValues }),
  } as unknown as UniverWorksheet
  const runtime = {
    univerAPI: {
      getActiveWorkbook: () => ({
        getActiveSheet: () => worksheet,
        getSheetBySheetId: () => worksheet,
      }),
    },
  } as unknown as UniverRuntime
  const read = vi.fn<(request: unknown) => Promise<WorkbookRangeResult>>()
  vi.stubGlobal('window', { desktopApi: { readWorkbookRange: read } })
  return { state, stateRef, runtime, worksheet, read, setValues, setMessage: vi.fn() }
}

function rangeResult(complete = true): WorkbookRangeResult {
  return {
    cells: [{ row: 0, column: 0, value: 100 }],
    rows: [],
    merges: [],
    hyperlinks: [],
    conditionalRules: [],
    autoFilter: null,
    dataValidations: [],
    sheetProtection: null,
    indexedThroughRow: complete ? 9 : 0,
    indexingComplete: complete,
  }
}

describe('completed workbook loading status', () => {
  it.each(['complete', 'indexing', 'failure'] as const)(
    'ignores a late viewport %s response after the real full preload completes',
    async (outcome) => {
      const f = fixture()
      let resolve!: (value: WorkbookRangeResult) => void
      let reject!: (error: Error) => void
      const viewportRead = new Promise<WorkbookRangeResult>((yes, no) => {
        resolve = yes
        reject = no
      })
      f.read.mockReturnValueOnce(viewportRead).mockResolvedValue(rangeResult())
      const visible = loadVisibleRange(f.runtime, f.stateRef, f.worksheet, f.setMessage)
      await preloadEntireWorkbook(f.runtime, f.stateRef, f.setMessage)
      expect(f.state.flags.preloadComplete).toBe(true)
      expect(f.setMessage).toHaveBeenLastCalledWith(t('appFullyLoaded'))
      // A completed save/action status must also survive the older viewport request.
      f.setMessage('Saved')
      if (outcome === 'failure') reject(new Error('old viewport request failed'))
      else resolve(rangeResult(outcome === 'complete'))
      await visible
      expect(f.setMessage).toHaveBeenLastCalledWith('Saved')
      expect(f.state.retryTimers.size).toBe(0)
      expect(f.setValues).toHaveBeenCalledOnce()
    },
  )

  it('clears existing indexing polls when the full preload finishes', async () => {
    const f = fixture()
    f.read.mockResolvedValueOnce(rangeResult(false)).mockResolvedValue(rangeResult())
    await loadVisibleRange(f.runtime, f.stateRef, f.worksheet, f.setMessage)
    expect(f.state.flags.preloadComplete).toBe(false)
    expect(f.state.retryTimers.size).toBe(1)
    expect(f.setMessage).toHaveBeenLastCalledWith(t('appIndexing', { name: 'Inputs', rows: '1' }))
    await preloadEntireWorkbook(f.runtime, f.stateRef, f.setMessage)
    expect(f.setMessage).toHaveBeenLastCalledWith(t('appFullyLoaded'))
    expect(f.state.retryTimers.size).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await loadVisibleRange(f.runtime, f.stateRef, f.worksheet, f.setMessage)
    expect(f.read).toHaveBeenCalledTimes(2)
    expect(f.setMessage).toHaveBeenLastCalledWith(t('appFullyLoaded'))
  })
})
