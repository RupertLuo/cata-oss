import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../src/renderer/univer-sync', () => ({
  captureVisualJournal: vi.fn(), pushVisualUndo: vi.fn(), readChartGridValues: vi.fn(),
  readChartRangeVector: vi.fn(), readDemoChartRangeVector: vi.fn(), restoreVisualJournal: vi.fn(),
}))
import { queueChartDataSync, type VisualSyncContext } from '../src/renderer/visual-edit-sync'
import { createEditJournal } from '../src/renderer/edit-journal'

afterEach(() => vi.useRealTimers())
describe('referenced chart title refresh', () => {
  it.each([true, false])('refreshes only a touched title cell (touched=%s) without writing chart edits', async (touched) => {
    vi.useFakeTimers()
    const chart = { chartTypes: ['barChart'], title: 'Chart', series: [{
      name: 'Prior cache', nameRef: "'Source data'!$B$4", categories: ['A'], values: [7],
      categoriesRef: "'Source data'!$A$5", valuesRef: "'Source data'!$B$5",
    }] }
    const state = { file: { visuals: [{ id: 'chart-1', kind: 'chart', chartPath: 'xl/charts/chart1.xml', chart }] }, editJournal: createEditJournal() }
    const refreshed = vi.fn()
    const context = {
      univerRef: { current: { univerAPI: { getActiveWorkbook: () => ({ getSheets: () => [{ getSheetId: () => 'source', getSheetName: () => 'Source data' }] }) } } },
      lazyWorkbookRef: { current: state }, chartSyncRef: { current: { timer: null, dirty: new Map() } },
      refreshLazyVisuals: refreshed, refreshDemoVisuals: vi.fn(), setMessage: vi.fn(), adapterRef: { current: null },
    } as unknown as VisualSyncContext
    queueChartDataSync(context, 'source', { startRow: 3, endRow: 3, startColumn: touched ? 1 : 2, endColumn: touched ? 1 : 2 })
    await vi.advanceTimersByTimeAsync(501)
    expect(refreshed).toHaveBeenCalledTimes(touched ? 1 : 0)
    expect(state.editJournal.chartEdits.size).toBe(0)
    expect(chart.series[0]).toMatchObject({ name: 'Prior cache', nameRef: "'Source data'!$B$4" })
  })
})
