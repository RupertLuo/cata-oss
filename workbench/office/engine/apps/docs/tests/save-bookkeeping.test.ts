import { canceled, failed, makeDiagnostic, success } from '@genoffice/office-runtime'
import { describe, expect, it, vi } from 'vitest'
import {
  bookkeepValidatedSaveResult,
  completeValidatedSaveBookkeeping,
} from '../src/main/save-bookkeeping'

describe('completeValidatedSaveBookkeeping', () => {
  it('installs the committed byte baseline and does not downgrade success for optional hook failures', () => {
    const bytes = Buffer.from('committed bytes')
    const installBaseline = vi.fn()
    const clearRecovery = vi.fn()

    expect(() =>
      completeValidatedSaveBookkeeping(
        { filePath: 'new.docx', bytes, previousPath: 'old.docx', grantPath: true, notify: true },
        {
          installBaseline,
          allowPath: vi.fn(),
          clearRecovery,
          pushRecent: vi.fn(() => {
            throw new Error('recent storage unavailable')
          }),
          notifySaved: vi.fn(() => {
            throw new Error('host callback failed')
          }),
        },
      ),
    ).not.toThrow()

    expect(installBaseline).toHaveBeenCalledWith('new.docx', bytes)
    expect(clearRecovery.mock.calls.map(([path]) => path)).toEqual(['new.docx', 'old.docx'])
  })

  it('clears one recovery epoch when source and destination are the same', () => {
    const clearRecovery = vi.fn()
    completeValidatedSaveBookkeeping(
      { filePath: 'same.docx', bytes: Buffer.alloc(0), previousPath: 'same.docx' },
      {
        installBaseline: vi.fn(),
        allowPath: vi.fn(),
        clearRecovery,
        pushRecent: vi.fn(),
        notifySaved: vi.fn(),
      },
    )
    expect(clearRecovery).toHaveBeenCalledOnce()
  })

  it('does not clear either recovery path for canceled or failed saves', () => {
    const clearRecovery = vi.fn()
    const deps = {
      installBaseline: vi.fn(),
      allowPath: vi.fn(),
      clearRecovery,
      pushRecent: vi.fn(),
      notifySaved: vi.fn(),
    }
    const failure = failed(
      makeDiagnostic({
        code: 'SAVE_REPLACE_FAILED',
        severity: 'error',
        module: 'docs',
        operation: 'save-as',
        stage: 'replace-target',
        message: 'Save failed.',
        recoverable: true,
        actions: ['retry'],
        targetChanged: false,
      }),
    )

    expect(bookkeepValidatedSaveResult(canceled(), { previousPath: 'old.docx' }, deps)).toBe(false)
    expect(bookkeepValidatedSaveResult(failure, { previousPath: 'old.docx' }, deps)).toBe(false)
    expect(clearRecovery).not.toHaveBeenCalled()
    expect(deps.installBaseline).not.toHaveBeenCalled()

    expect(
      bookkeepValidatedSaveResult(
        success({ filePath: 'new.docx', bytes: Buffer.from('saved'), targetChanged: true }),
        { previousPath: 'old.docx' },
        deps,
      ),
    ).toBe(true)
    expect(clearRecovery.mock.calls.map(([path]) => path)).toEqual(['new.docx', 'old.docx'])
  })
})
