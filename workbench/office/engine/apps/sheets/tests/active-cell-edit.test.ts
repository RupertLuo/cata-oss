import { describe, expect, it, vi } from 'vitest'

import { commitActiveCellEdit } from '../src/renderer/active-cell-edit'

describe('commitActiveCellEdit', () => {
  it('does nothing for a workbook without an active editor', async () => {
    const endEditingAsync = vi.fn()

    await expect(
      commitActiveCellEdit({ isCellEditing: () => false, endEditingAsync }),
    ).resolves.toBe(true)
    expect(endEditingAsync).not.toHaveBeenCalled()
  })

  it('commits the active editor before allowing a save or close', async () => {
    let editing = true
    const endEditingAsync = vi.fn(async (save: boolean) => {
      editing = false
      return save
    })

    await expect(
      commitActiveCellEdit({ isCellEditing: () => editing, endEditingAsync }),
    ).resolves.toBe(true)
    expect(endEditingAsync).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('fails closed when the active editor cannot be committed', async () => {
    await expect(
      commitActiveCellEdit({ isCellEditing: () => true }),
    ).resolves.toBe(false)
    await expect(
      commitActiveCellEdit({
        isCellEditing: () => true,
        endEditingAsync: async () => false,
      }),
    ).resolves.toBe(false)
  })
})
