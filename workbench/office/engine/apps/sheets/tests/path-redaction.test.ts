import { describe, expect, it } from 'vitest'

import { sheetsDiagnostic } from '../src/main/sheets-diagnostics'
import { ABSOLUTE_PATH_PLACEHOLDER, redactAbsolutePaths } from '../src/main/path-redaction'
import { XlsxSidecarError } from '../src/main/xlsx-sidecar-client'

const pathCases = [
  ['macOS volume', 'open failed at "/Volumes/Finance Team/secret workbook.xlsx"'],
  ['unquoted macOS volume', 'open failed at /Volumes/Finance/secret.xlsx'],
  ['unquoted POSIX with spaces', 'open failed at /tmp/private workbook.xlsx'],
  ['arbitrary POSIX', 'open failed at /srv/acme/Finance/secret.xlsx'],
  ['UNC', String.raw`open failed at \\server\share\Finance\secret.xlsx`],
  ['extended drive', String.raw`open failed at "\\?\C:\Program Files\Finance\binary.exe"`],
  ['extended UNC', String.raw`open failed at '\\?\UNC\server\share\Finance\secret.xlsx'`],
  ['drive with spaces', String.raw`open failed at "D:\Finance Files\secret workbook.xlsx"`],
] as const

describe('redactAbsolutePaths', () => {
  it.each(pathCases)('redacts %s through the real sidecar diagnostic path', (_name, pathLine) => {
    const diagnostic = sheetsDiagnostic(
      new XlsxSidecarError('XLSX sidecar request failed.', 'request-failed', {
        requestId: 'request-private-path',
        sidecarCode: 'workbook_error',
        stderr: `${pathLine}\nstderr marker once`,
      }),
      'open',
      'sidecar',
      {},
    )

    expect(diagnostic).toMatchObject({
      code: 'SIDECAR_REQUEST_FAILED',
      context: {
        sidecarCode: 'workbook_error',
        sidecarRequestId: 'request-private-path',
      },
    })
    expect(diagnostic.technicalDetail).toContain('XLSX sidecar request failed.')
    expect(diagnostic.technicalDetail).toContain(ABSOLUTE_PATH_PLACEHOLDER)
    expect(diagnostic.technicalDetail?.match(/stderr marker once/g)).toHaveLength(1)
    for (const sentinel of ['server', 'share', 'secret', 'Finance', 'binary.exe']) {
      expect(diagnostic.technicalDetail).not.toContain(sentinel)
    }
    expect(diagnostic.technicalDetail?.length).toBeLessThanOrEqual(
      'XLSX sidecar request failed.'.length + 1 + 8_192,
    )
  })

  it('keeps ordinary formula and prose slashes intact', () => {
    const input = [
      '=SUM(A1/B1)+IF(C1/D1>1,1,0)',
      '=SUM(A1 / B1)+C1 / D1',
      'ratio A1/B1 and date 2026/08/06',
      'ratio A / B remains prose',
      '/ path is not an absolute path',
      'https://example.test/workbook/help',
    ].join('\n')

    expect(redactAbsolutePaths(input)).toBe(input)
  })

  it('keeps spaced formula and prose slashes intact through the real diagnostic path', () => {
    const stderr = ['=SUM(A1 / B1)+C1 / D1', 'ratio A / B remains prose'].join('\n')
    const diagnostic = sheetsDiagnostic(
      new XlsxSidecarError('XLSX sidecar request failed.', 'request-failed', { stderr }),
      'open',
      'sidecar',
      {},
    )

    expect(diagnostic.technicalDetail).toBe(`XLSX sidecar request failed.\n${stderr}`)
  })

  it('bounds the stderr tail after redaction', () => {
    const diagnostic = sheetsDiagnostic(
      new XlsxSidecarError('XLSX sidecar exited unexpectedly.', 'exited', {
        exitCode: 9,
        stderr: `${'x'.repeat(9_000)}\n/Volumes/Finance/secret.xlsx`,
      }),
      'open',
      'sidecar',
      {},
    )

    expect(diagnostic.technicalDetail).toContain(ABSOLUTE_PATH_PLACEHOLDER)
    expect(diagnostic.technicalDetail).not.toContain('Finance')
    expect(diagnostic.technicalDetail?.length).toBeLessThanOrEqual(
      'XLSX sidecar exited unexpectedly.'.length + 1 + 8_192,
    )
  })
})
