import { describe, expect, it, vi } from 'vitest'

import { installWorkbookWhenReady } from '../src/renderer/sheets-host-startup'

describe('Sheets host startup', () => {
  it('retries when Univer has not registered the workbook or active sheet yet', () => {
    const pending: Array<() => void> = []
    const worksheet = { id: 'sheet-1' }
    const workbook = { getActiveSheet: vi.fn<() => typeof worksheet | null>() }
    const getActiveWorkbook = vi
      .fn<() => typeof workbook | null>()
      .mockReturnValueOnce(null)
      .mockReturnValue(workbook)
    workbook.getActiveSheet.mockReturnValueOnce(null).mockReturnValue(worksheet)
    const install = vi.fn()

    installWorkbookWhenReady({
      isCurrent: () => true,
      getActiveWorkbook,
      install,
      schedule: (callback) => {
        pending.push(callback)
      },
    })

    expect(pending).toHaveLength(1)
    pending.shift()!()
    expect(install).not.toHaveBeenCalled()
    expect(pending).toHaveLength(1)
    pending.shift()!()
    expect(install).not.toHaveBeenCalled()
    expect(pending).toHaveLength(1)
    pending.shift()!()

    expect(install).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledWith(workbook, worksheet)
    expect(pending).toHaveLength(0)
  })

  it('abandons a queued install after the workbook state is replaced', () => {
    const pending: Array<() => void> = []
    const install = vi.fn()

    installWorkbookWhenReady({
      isCurrent: () => false,
      getActiveWorkbook: vi.fn(),
      install,
      schedule: (callback) => {
        pending.push(callback)
      },
    })

    pending.shift()!()
    expect(install).not.toHaveBeenCalled()
    expect(pending).toHaveLength(0)
  })

  it('retries incomplete view restoration through the same bounded startup owner', () => {
    const pending: Array<() => void> = []
    const worksheet = { id: 'sheet-1' }
    const workbook = { getActiveSheet: () => worksheet }
    const install = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    installWorkbookWhenReady({
      isCurrent: () => true, getActiveWorkbook: () => workbook, install,
      schedule: (callback) => pending.push(callback),
    })
    pending.shift()!()
    expect(pending).toHaveLength(1)
    pending.shift()!()
    expect(install).toHaveBeenCalledTimes(2)
    expect(pending).toHaveLength(0)
  })

  it('bounds unsuccessful restoration retries and stops when its workbook is replaced', () => {
    const pending: Array<() => void> = []
    const workbook = { getActiveSheet: () => ({ id: 'sheet-1' }) }
    const unavailable = vi.fn()
    const install = vi.fn(() => false)
    let current = true
    const start = () => installWorkbookWhenReady({
      isCurrent: () => current, getActiveWorkbook: () => workbook, install,
      schedule: (callback) => pending.push(callback), maxAttempts: 2, onUnavailable: unavailable,
    })
    start()
    pending.shift()!()
    pending.shift()!()
    expect(install).toHaveBeenCalledTimes(2)
    expect(unavailable).toHaveBeenCalledOnce()
    expect(pending).toHaveLength(0)
    start()
    pending.shift()!()
    current = false
    pending.shift()!()
    expect(install).toHaveBeenCalledTimes(3)
    expect(unavailable).toHaveBeenCalledOnce()
    expect(pending).toHaveLength(0)
  })
})
