import { describe, expect, it, vi } from 'vitest'

import {
  closeWorkbookAfterActiveCellCommit,
  saveWorkbookAfterActiveCellCommit,
  subscribeWorkbookCloseSave,
} from '../src/renderer/workspace-close-save'

describe('Sheets workspace close-save subscription', () => {
  it('reports false when the final pending workspace save rejects', async () => {
    let requestCloseSave: (() => void) | undefined
    const reportCloseSaveResult = vi.fn()
    const unsubscribe = vi.fn()
    const closeSave = vi.fn(async () => {
      throw new Error('final canonical commit failed')
    })

    expect(
      subscribeWorkbookCloseSave(
        {
          onCloseSaveRequest: (listener) => {
            requestCloseSave = listener
            return unsubscribe
          },
          reportCloseSaveResult,
        },
        closeSave,
      ),
    ).toBe(unsubscribe)

    requestCloseSave?.()
    await vi.waitFor(() => expect(reportCloseSaveResult).toHaveBeenCalledWith(false))
    expect(closeSave).toHaveBeenCalledOnce()
  })
})

describe('Sheets Workbench active-cell save flow', () => {
  it('commits the active cell before an explicit workspace save', async () => {
    const order: string[] = []

    await expect(
      saveWorkbookAfterActiveCellCommit({
        commitActiveCellEdit: async () => {
          order.push('commit-cell')
          return true
        },
        persist: async () => {
          order.push('persist-workspace')
        },
      }),
    ).resolves.toBe(true)

    expect(order).toEqual(['commit-cell', 'persist-workspace'])
  })

  it('does not save when an active cell cannot be committed', async () => {
    const persist = vi.fn()

    await expect(
      saveWorkbookAfterActiveCellCommit({
        commitActiveCellEdit: async () => false,
        persist,
      }),
    ).resolves.toBe(false)

    expect(persist).not.toHaveBeenCalled()
  })

  it('cancels the close when the active cell cannot be committed', async () => {
    const hasPendingEdits = vi.fn()
    const persist = vi.fn()
    const reportCloseSaveResult = vi.fn()

    await expect(
      closeWorkbookAfterActiveCellCommit({
        commitActiveCellEdit: async () => false,
        hasPendingEdits,
        persist,
        reportCloseSaveResult,
      }),
    ).resolves.toBe(false)

    expect(hasPendingEdits).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(reportCloseSaveResult).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('rechecks the journal only after committing the active cell, then reports the final save result', async () => {
    const order: string[] = []
    let pending = false
    const reportCloseSaveResult = vi.fn((ok: boolean) => order.push(`report:${ok}`))

    await expect(
      closeWorkbookAfterActiveCellCommit({
        commitActiveCellEdit: async () => {
          order.push('commit-cell')
          pending = true
          return true
        },
        hasPendingEdits: () => {
          order.push(`pending:${pending}`)
          return pending
        },
        persist: async () => {
          order.push('persist-workspace')
          pending = false
        },
        reportCloseSaveResult,
      }),
    ).resolves.toBe(true)

    expect(order).toEqual([
      'commit-cell',
      'pending:true',
      'persist-workspace',
      'pending:false',
      'report:true',
    ])
  })
})
