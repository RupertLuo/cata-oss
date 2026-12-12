import { describe, expect, it } from 'vitest'
import { diagnosticFromUnknown, makeDiagnostic } from '../src/index'

describe('diagnosticFromUnknown', () => {
  it.each([
    ['ENOENT', 'read', 'FILE_NOT_FOUND'],
    ['EACCES', 'read', 'FILE_ACCESS_DENIED'],
    ['EPERM', 'write-temp', 'FILE_ACCESS_DENIED'],
    ['EBUSY', 'replace-target', 'FILE_LOCKED'],
    ['EPERM', 'replace-target', 'SAVE_REPLACE_FAILED'],
    ['EACCES', 'replace-target', 'SAVE_REPLACE_FAILED'],
    ['ENOSPC', 'write-temp', 'DISK_FULL'],
    ['EDQUOT', 'write-temp', 'DISK_FULL'],
  ] as const)('maps %s at %s to %s', (osCode, stage, code) => {
    const diagnostic = diagnosticFromUnknown(
      { code: osCode },
      {
        module: 'docs',
        operation: 'save',
        stage,
        message: 'The document could not be saved.',
      },
    )

    expect(diagnostic.code).toBe(code)
  })

  it('uses error defaults when no recovery actions are supplied', () => {
    const diagnostic = diagnosticFromUnknown(new Error('access failed'), {
      module: 'docs',
      operation: 'open',
      stage: 'read',
      message: 'The document could not be opened.',
    })

    expect(diagnostic.severity).toBe('error')
    expect(diagnostic.actions).toEqual([])
    expect(diagnostic.recoverable).toBe(false)
  })

  it('omits technical detail when the unknown value has no error detail', () => {
    const diagnostic = diagnosticFromUnknown(
      { code: 'ENOENT' },
      {
        module: 'docs',
        operation: 'open',
        stage: 'read',
        message: 'The document could not be opened.',
      },
    )

    expect(diagnostic).not.toHaveProperty('technicalDetail')
  })

  it('copies recovery actions and marks diagnostics recoverable', () => {
    const actions: Array<'retry' | 'save-as'> = ['retry', 'save-as']
    const diagnostic = diagnosticFromUnknown(new Error('disk full'), {
      module: 'docs',
      operation: 'save',
      stage: 'write-temp',
      message: 'The document could not be saved.',
      actions,
    })

    expect(diagnostic.actions).toEqual(actions)
    expect(diagnostic.actions).not.toBe(actions)
    expect(diagnostic.recoverable).toBe(true)
  })

  it('preserves the original error name, message, and stack as technical detail', () => {
    const error = new TypeError('invalid document package')
    const diagnostic = diagnosticFromUnknown(error, {
      module: 'docs',
      operation: 'open',
      stage: 'parse',
      message: 'The document could not be opened.',
    })

    expect(diagnostic.technicalDetail).toContain(error.name)
    expect(diagnostic.technicalDetail).toContain(error.message)
    expect(diagnostic.technicalDetail).toContain(error.stack)
  })
})

describe('makeDiagnostic', () => {
  it('creates a UUID and whitelists diagnostic context', () => {
    const untrustedContext = {
      fileName: 'report.docx',
      causeCode: 'PACKAGE_INVALID' as const,
      filePath: 'C:\\Users\\kailu\\Documents\\report.docx',
    }
    const diagnostic = makeDiagnostic({
      code: 'FILE_NOT_FOUND',
      severity: 'error',
      module: 'docs',
      operation: 'open',
      stage: 'read',
      message: 'The document could not be opened.',
      recoverable: false,
      actions: [],
      context: untrustedContext,
    })

    expect(diagnostic.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(diagnostic.context).toEqual({
      fileName: 'report.docx',
      causeCode: 'PACKAGE_INVALID',
    })
    expect(Object.keys(diagnostic.context)).toEqual(['fileName', 'causeCode'])
    expect(diagnostic.context).not.toHaveProperty('filePath')
    expect(diagnostic).not.toHaveProperty('filePath')
  })

  it('omits context properties whose values are undefined', () => {
    const diagnostic = makeDiagnostic({
      code: 'INTERNAL_ERROR',
      severity: 'error',
      module: 'docs',
      operation: 'open',
      stage: 'read',
      message: 'The document could not be opened.',
      recoverable: false,
      actions: [],
      context: {
        fileName: undefined,
        causeCode: undefined,
        osCode: undefined,
      },
    })

    expect(Object.keys(diagnostic.context)).toEqual([])
    expect(diagnostic).not.toHaveProperty('technicalDetail')
    expect(diagnostic).not.toHaveProperty('targetChanged')
  })
})
