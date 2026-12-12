import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { OfficeDiagnosticCode } from '@genoffice/office-runtime'
import { sheetsDiagnostic } from '../src/main/sheets-diagnostics'
import { XlsxSidecarError, type XlsxSidecarErrorKind } from '../src/main/xlsx-sidecar-client'
import { workbookSaveResultSchema } from '../src/shared/desktop-api'

const sidecarCodes: ReadonlyArray<readonly [XlsxSidecarErrorKind, OfficeDiagnosticCode]> = [
  ['not-found', 'SIDECAR_NOT_FOUND'],
  ['spawn-failed', 'SIDECAR_SPAWN_FAILED'],
  ['version-mismatch', 'SIDECAR_VERSION_MISMATCH'],
  ['timeout', 'SIDECAR_TIMEOUT'],
  ['invalid-response', 'SIDECAR_INVALID_RESPONSE'],
  ['request-failed', 'SIDECAR_REQUEST_FAILED'],
  ['exited', 'SIDECAR_EXITED'],
]

describe('sheetsDiagnostic', () => {
  it.each(sidecarCodes)('maps %s to %s', (kind, code) => {
    const diagnostic = sheetsDiagnostic(
      new XlsxSidecarError('typed sidecar failure', kind),
      'open',
      'sidecar',
      {},
    )

    expect(diagnostic).toMatchObject({
      code,
      severity: 'error',
      module: 'sheets',
      operation: 'open',
      stage: 'sidecar',
    })
  })

  it('preserves typed sidecar identity and bounds technical stderr without stack or inputs', () => {
    const error = new XlsxSidecarError('typed sidecar failure', 'exited', {
      requestId: 'request-7',
      sidecarCode: 'workbook_error',
      exitCode: 7,
      signal: 'SIGTERM',
      stderr: 'x'.repeat(9_000),
    })
    Object.assign(error, {
      stack: 'stack with C:\\Users\\person\\secret.xlsx and cell A1=private',
      workbookPath: 'C:\\Users\\person\\secret.xlsx',
      cellValue: 'private',
    })

    const diagnostic = sheetsDiagnostic(error, 'open', 'sidecar', {
      sessionId: 'session-7',
      workbookPath: 'C:\\Users\\person\\secret.xlsx',
      cellValue: 'private',
    } as never)

    expect(diagnostic.context).toEqual({
      sessionId: 'session-7',
      sidecarCode: 'workbook_error',
      sidecarRequestId: 'request-7',
      exitCode: 7,
      signal: 'SIGTERM',
    })
    expect(diagnostic.technicalDetail).toBe(`typed sidecar failure\n${'x'.repeat(8_192)}`)
    expect(JSON.stringify(diagnostic)).not.toContain('secret.xlsx')
    expect(JSON.stringify(diagnostic)).not.toContain('private')
  })

  it('keeps an opaque workbook_error as SIDECAR_REQUEST_FAILED', () => {
    const diagnostic = sheetsDiagnostic(
      new XlsxSidecarError('无法读取工作簿', 'request-failed', {
        requestId: 'request-business',
        sidecarCode: 'workbook_error',
      }),
      'open',
      'sidecar',
      {},
    )

    expect(diagnostic.code).toBe('SIDECAR_REQUEST_FAILED')
    expect(diagnostic.context).toMatchObject({
      sidecarRequestId: 'request-business',
      sidecarCode: 'workbook_error',
    })
  })

  it('maps Zod request failures to IPC_VALIDATION_FAILED without echoing input', () => {
    const parsed = z
      .object({ sessionId: z.string().uuid() })
      .safeParse({ sessionId: 'private-cell-value' })
    if (parsed.success) throw new Error('Expected the request fixture to fail validation.')

    const diagnostic = sheetsDiagnostic(parsed.error, 'save', 'route', {})

    expect(diagnostic.code).toBe('IPC_VALIDATION_FAILED')
    expect(diagnostic).not.toHaveProperty('technicalDetail')
    expect(JSON.stringify(diagnostic)).not.toContain('private-cell-value')
  })
})

const officeDiagnosticCodes = [
  'INTERNAL_ERROR',
  'IPC_VALIDATION_FAILED',
  'FILE_UNSUPPORTED',
  'FILE_NOT_FOUND',
  'FILE_ACCESS_DENIED',
  'FILE_LOCKED',
  'DISK_FULL',
  'PACKAGE_INVALID',
  'PACKAGE_PART_MISSING',
  'PACKAGE_ENCRYPTED',
  'OOXML_PARSE_FAILED',
  'OOXML_UNSUPPORTED_FEATURE',
  'SAVE_EXTERNAL_MODIFIED',
  'SAVE_SERIALIZE_FAILED',
  'SAVE_VERIFY_FAILED',
  'SAVE_TEMP_WRITE_FAILED',
  'SAVE_REPLACE_FAILED',
  'SAVE_RELOAD_FAILED',
  'RECOVERY_WRITE_FAILED',
  'SESSION_STALE',
  'RENDERER_CRASHED',
  'SIDECAR_NOT_FOUND',
  'SIDECAR_SPAWN_FAILED',
  'SIDECAR_VERSION_MISMATCH',
  'SIDECAR_TIMEOUT',
  'SIDECAR_INVALID_RESPONSE',
  'SIDECAR_REQUEST_FAILED',
  'SIDECAR_EXITED',
] as const satisfies readonly OfficeDiagnosticCode[]

function diagnostic(code: OfficeDiagnosticCode) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    code,
    severity: 'error' as const,
    module: 'sheets' as const,
    operation: 'save' as const,
    stage: 'sidecar' as const,
    message: 'Save failed.',
    recoverable: false,
    actions: [],
    context: {},
  }
}

describe('workbookSaveResultSchema', () => {
  it.each(officeDiagnosticCodes)('accepts failed diagnostics with code %s', (code) => {
    expect(workbookSaveResultSchema.parse({ status: 'failed', error: diagnostic(code) })).toEqual({
      status: 'failed',
      error: diagnostic(code),
    })
  })

  it('rejects unknown diagnostic codes and extra diagnostic properties', () => {
    expect(() =>
      workbookSaveResultSchema.parse({
        status: 'failed',
        error: { ...diagnostic('INTERNAL_ERROR'), code: 'NOT_AN_OFFICE_CODE' },
      }),
    ).toThrow()
    expect(() =>
      workbookSaveResultSchema.parse({
        status: 'failed',
        error: { ...diagnostic('INTERNAL_ERROR'), workbookPath: 'secret.xlsx' },
      }),
    ).toThrow()
  })

  it('accepts a typed verification cause without overloading the OS code', () => {
    const failed = {
      status: 'failed' as const,
      error: {
        ...diagnostic('SAVE_VERIFY_FAILED'),
        context: { causeCode: 'PACKAGE_INVALID' as const },
      },
    }

    expect(workbookSaveResultSchema.parse(failed)).toEqual(failed)
    expect(failed.error.context).not.toHaveProperty('osCode')
  })

  it('keeps canceled and current successful workbook payloads as a strict union', () => {
    expect(workbookSaveResultSchema.parse({ status: 'canceled' })).toEqual({
      status: 'canceled',
    })
    expect(
      workbookSaveResultSchema.parse({
        status: 'success',
        file: minimalWorkbookFile(),
        touchedEntries: ['xl/workbook.xml'],
        warnings: [],
      }),
    ).toMatchObject({ status: 'success', file: { name: 'Book.xlsx' } })
    expect(() => workbookSaveResultSchema.parse({ status: 'canceled', canceled: true })).toThrow()
  })
})

function minimalWorkbookFile() {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    name: 'Book.xlsx',
    path: 'Book.xlsx',
    sha256: 'a'.repeat(64),
    entryCount: 3,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 1,
        columnCount: 1,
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
      },
    ],
    styles: [],
    dxfStyles: [],
    visuals: [],
    definedNames: [],
    readOnly: false,
  }
}
