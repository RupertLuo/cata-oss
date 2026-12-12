import { ZodError } from 'zod'

import {
  makeDiagnostic,
  type OfficeDiagnostic,
  type OfficeDiagnosticCode,
  type OfficeErrorStage,
  type OfficeOperation,
} from '@genoffice/office-runtime'
import { XlsxSidecarError, type XlsxSidecarErrorKind } from './xlsx-sidecar-client'
import { redactAbsolutePaths } from './path-redaction'

const MAX_STDERR_LENGTH = 8_192

const SIDECAR_CODES = {
  'not-found': 'SIDECAR_NOT_FOUND',
  'spawn-failed': 'SIDECAR_SPAWN_FAILED',
  'version-mismatch': 'SIDECAR_VERSION_MISMATCH',
  timeout: 'SIDECAR_TIMEOUT',
  'invalid-response': 'SIDECAR_INVALID_RESPONSE',
  'request-failed': 'SIDECAR_REQUEST_FAILED',
  exited: 'SIDECAR_EXITED',
} as const satisfies Record<XlsxSidecarErrorKind, OfficeDiagnosticCode>

type SheetsDiagnosticContext = Pick<
  OfficeDiagnostic['context'],
  'sessionId' | 'fileName' | 'extension' | 'packagePart'
>

export class SessionStaleError extends Error {
  constructor() {
    super('The workbook session is stale.')
    this.name = 'SessionStaleError'
  }
}

export function sheetsDiagnostic(
  error: unknown,
  operation: OfficeOperation,
  stage: OfficeErrorStage,
  context: SheetsDiagnosticContext,
): OfficeDiagnostic {
  if (error instanceof SessionStaleError) {
    return makeDiagnostic({
      code: 'SESSION_STALE',
      severity: 'error',
      module: 'sheets',
      operation,
      stage,
      message: 'The spreadsheet session is no longer available.',
      recoverable: true,
      actions: ['retry'],
      context,
    })
  }
  if (error instanceof XlsxSidecarError) {
    const stderr = error.details.stderr
      ? redactAbsolutePaths(error.details.stderr).slice(-MAX_STDERR_LENGTH)
      : undefined
    const technicalDetail = stderr ? `${error.message}\n${stderr}` : error.message
    return makeDiagnostic({
      code: SIDECAR_CODES[error.kind],
      severity: 'error',
      module: 'sheets',
      operation,
      stage,
      message: 'The spreadsheet sidecar operation failed.',
      technicalDetail,
      recoverable: false,
      actions: [],
      context: {
        ...context,
        ...(error.details.sidecarCode === undefined
          ? {}
          : { sidecarCode: error.details.sidecarCode }),
        ...(error.details.requestId === undefined
          ? {}
          : { sidecarRequestId: error.details.requestId }),
        ...(error.details.exitCode === undefined ? {} : { exitCode: error.details.exitCode }),
        ...(error.details.signal === undefined ? {} : { signal: error.details.signal }),
      },
    })
  }

  return makeDiagnostic({
    code: error instanceof ZodError ? 'IPC_VALIDATION_FAILED' : 'INTERNAL_ERROR',
    severity: 'error',
    module: 'sheets',
    operation,
    stage,
    message:
      error instanceof ZodError
        ? 'The spreadsheet request was invalid.'
        : 'The spreadsheet operation failed.',
    recoverable: false,
    actions: [],
    context,
  })
}
