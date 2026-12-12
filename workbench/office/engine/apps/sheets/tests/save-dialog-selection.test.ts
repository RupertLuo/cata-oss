import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { resolveSaveDialogSelection } from '../src/main/save-dialog-selection'

describe('resolveSaveDialogSelection', () => {
  it('keeps the save handler wired to this production decision point', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )

    expect(source).toContain('const outcome = resolveSaveDialogSelection(selection)')
    expect(source).toContain("if (outcome.status !== 'selected') return outcome")
    expect(source).not.toContain('saveDialogPath(selection)')
    expect(source).not.toMatch(/selection\.canceled\s*\|\|\s*!selection\.filePath\b/)
  })

  it('uses the explicit canceled boolean as the only cancellation signal', () => {
    expect(resolveSaveDialogSelection({ canceled: true, filePath: undefined })).toEqual({
      status: 'canceled',
    })
    expect(resolveSaveDialogSelection({ canceled: true, filePath: 'unexpected.xlsx' })).toEqual({
      status: 'canceled',
    })
  })

  it('returns a selected path from a non-canceled dialog', () => {
    expect(resolveSaveDialogSelection({ canceled: false, filePath: 'selected.xlsx' })).toEqual({
      status: 'selected',
      filePath: 'selected.xlsx',
    })
  })

  it('returns a structured failure for a malformed non-canceled result', () => {
    const outcome = resolveSaveDialogSelection({ canceled: false, filePath: undefined })

    expect(outcome.status).toBe('failed')
    if (outcome.status !== 'failed') throw new Error('Expected a failed dialog outcome.')
    expect(outcome.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      module: 'sheets',
      operation: 'save',
      stage: 'route',
      message: 'The spreadsheet operation failed.',
    })
  })
})
