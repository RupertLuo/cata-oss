import { afterEach, describe, expect, it, vi } from 'vitest'
import { queueSparklineInstall, queueVisualInstall } from '../src/renderer/univer-sync'
import { installWorkbookVisuals, isWorkbookCanvasMounted } from '../src/renderer/WorkbookVisuals'

vi.mock('../src/renderer/WorkbookVisuals', async (original) => ({
  ...await original<typeof import('../src/renderer/WorkbookVisuals')>(),
  isWorkbookCanvasMounted: vi.fn(),
  installWorkbookVisuals: vi.fn(() => []),
}))

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

function fixture() {
  const runtime = { univerAPI: { getActiveWorkbook: () => ({
    getActiveSheet: () => ({ getSheetId: () => 'sheet-1' }),
  }) } }
  const state = { current: { file: { visuals: [] }, editJournal: {
    visualAdds: [], visualEdits: new Map(),
  } } }
  const dispose = vi.fn()
  const visuals = { current: [{ dispose }] }
  const timer = { current: null as ReturnType<typeof setTimeout> | null }
  const queue = () => queueVisualInstall(runtime as never, state as never, visuals, timer, 'sheet-1')
  return { state, dispose, visuals, timer, queue }
}

describe('visual canvas readiness', () => {
  it('also defers sparkline replacement until its canvas is mounted', () => {
    vi.useFakeTimers()
    vi.mocked(isWorkbookCanvasMounted).mockReturnValue(false)
    const f = fixture()
    const runtime = { univerAPI: { getActiveWorkbook: () => ({
      getActiveSheet: () => ({ getSheetId: () => 'sheet-1' }),
    }) } }
    const state = { current: { file: { sheets: [] }, editJournal: { sparklineAdds: [] } } }
    queueSparklineInstall(runtime as never, state as never, f.visuals, f.timer, 'sheet-1')
    vi.advanceTimersByTime(200)
    expect(f.dispose).not.toHaveBeenCalled()
    vi.mocked(isWorkbookCanvasMounted).mockReturnValue(true)
    vi.advanceTimersByTime(100)
    expect(f.dispose).toHaveBeenCalledTimes(1)
    expect(f.timer.current).toBeNull()
  })

  it('waits for mount without disposing existing visuals, then installs once', () => {
    vi.useFakeTimers()
    vi.mocked(isWorkbookCanvasMounted).mockReturnValue(false)
    const f = fixture(); f.queue()
    vi.advanceTimersByTime(300)
    expect(installWorkbookVisuals).not.toHaveBeenCalled()
    expect(f.dispose).not.toHaveBeenCalled()
    vi.mocked(isWorkbookCanvasMounted).mockReturnValue(true)
    vi.advanceTimersByTime(100)
    expect(installWorkbookVisuals).toHaveBeenCalledTimes(1)
    expect(f.dispose).toHaveBeenCalledTimes(1)
    expect(f.timer.current).toBeNull()
  })

  it('cancels stale work and bounds an unavailable canvas to 50 checks', () => {
    vi.useFakeTimers()
    vi.mocked(isWorkbookCanvasMounted).mockReturnValue(false)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = fixture(); f.queue()
    f.state.current = null as never
    vi.advanceTimersByTime(100)
    expect(isWorkbookCanvasMounted).not.toHaveBeenCalled()
    const g = fixture(); g.queue()
    vi.advanceTimersByTime(6000)
    expect(isWorkbookCanvasMounted).toHaveBeenCalledTimes(50)
    expect(warning).toHaveBeenCalledTimes(1)
    expect(installWorkbookVisuals).not.toHaveBeenCalled()
    expect(g.timer.current).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})
