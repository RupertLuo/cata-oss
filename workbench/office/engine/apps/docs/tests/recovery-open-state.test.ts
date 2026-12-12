import { describe, expect, it } from 'vitest'
import {
  buildRendererCloseState,
  shouldClearRecoveryOnDiscard,
} from '../src/shared/recovery-open-state'

describe('recovered document lifecycle', () => {
  it('reports a restored document dirty and asks main to preserve its only recovery copy', () => {
    expect(
      buildRendererCloseState({
        hasDocument: true,
        compositeDirty: true,
        autoSave: false,
        filePath: 'report.docx',
        recovered: true,
      }),
    ).toEqual({
      dirty: true,
      autoSave: false,
      filePath: 'report.docx',
      preserveRecovery: true,
    })
  })

  it('does not delete the only recovery copy when a recovered document closes unsaved', () => {
    expect(shouldClearRecoveryOnDiscard({ preserveRecovery: true })).toBe(false)
    expect(shouldClearRecoveryOnDiscard({ preserveRecovery: false })).toBe(true)
  })

  it('reports clean after successful save clears recovered provenance', () => {
    expect(
      buildRendererCloseState({
        hasDocument: true,
        compositeDirty: false,
        autoSave: false,
        filePath: 'report.docx',
        recovered: false,
      }),
    ).toEqual({
      dirty: false,
      autoSave: false,
      filePath: 'report.docx',
      preserveRecovery: false,
    })
  })
})
