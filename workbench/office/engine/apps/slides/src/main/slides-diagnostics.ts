import { basename } from 'node:path'
import {
  canceled,
  diagnosticFromUnknown,
  failed,
  makeDiagnostic,
  type OfficeErrorStage,
  type OfficeResult,
} from '@genoffice/office-runtime'

export function canceledSlidesSave(): OfficeResult<never> {
  return canceled()
}

export function invalidSlidesSaveOptions<T = never>(): OfficeResult<T> {
  return failed(
    makeDiagnostic({
      code: 'IPC_VALIDATION_FAILED',
      severity: 'error',
      module: 'slides',
      operation: 'save',
      stage: 'route',
      message: 'The presentation save request was invalid.',
      recoverable: false,
      actions: [],
      targetChanged: false,
      context: {},
    }),
  )
}

export function missingSlidesSession<T = never>(
  operation: 'save' | 'save-as' = 'save',
): OfficeResult<T> {
  return failed(
    makeDiagnostic({
      code: 'SESSION_STALE',
      severity: 'error',
      module: 'slides',
      operation,
      stage: 'serialize',
      message: 'The presentation session is no longer available.',
      recoverable: true,
      actions: ['reload', 'save-as'],
      targetChanged: false,
      context: {},
    }),
  )
}

export function failedSlidesSave<T = never>(
  error: unknown,
  options: {
    operation: 'save' | 'save-as'
    stage: 'serialize' | 'verify' | 'replace-target' | 'reload'
    filePath?: string
  },
): OfficeResult<T> {
  const mapping = SAVE_FAILURES[options.stage]
  return failed({
    ...diagnosticFromUnknown(error, {
      module: 'slides',
      operation: options.operation,
      stage: options.stage,
      message: mapping.message,
      ...(options.filePath === undefined ? {} : { fileName: fileNameOf(options.filePath) }),
      actions: [...mapping.actions],
    }),
    code: mapping.code,
    targetChanged: options.stage === 'reload',
  })
}

export function failedSlidesOpen<T = never>(error: unknown, filePath?: string): OfficeResult<T> {
  return failed({
    ...diagnosticFromUnknown(error, {
      module: 'slides',
      operation: 'open',
      stage: 'parse',
      message: 'The presentation package could not be parsed.',
      ...(filePath === undefined ? {} : { fileName: fileNameOf(filePath) }),
      actions: ['retry', 'copy-diagnostics'],
    }),
    code: 'OOXML_PARSE_FAILED',
    targetChanged: false,
  })
}

const SAVE_FAILURES = {
  serialize: {
    code: 'SAVE_SERIALIZE_FAILED',
    message: 'The presentation could not be serialized.',
    actions: ['retry', 'save-as'],
  },
  verify: {
    code: 'SAVE_VERIFY_FAILED',
    message: 'The generated presentation did not pass validation.',
    actions: ['retry', 'save-as'],
  },
  'replace-target': {
    code: 'SAVE_REPLACE_FAILED',
    message: 'The target presentation could not be replaced.',
    actions: ['retry', 'save-as'],
  },
  reload: {
    code: 'SAVE_RELOAD_FAILED',
    message: 'The saved presentation could not be reloaded.',
    actions: ['reload', 'save-as'],
  },
} as const satisfies Record<
  Extract<OfficeErrorStage, 'serialize' | 'verify' | 'replace-target' | 'reload'>,
  {
    code:
      'SAVE_SERIALIZE_FAILED' | 'SAVE_VERIFY_FAILED' | 'SAVE_REPLACE_FAILED' | 'SAVE_RELOAD_FAILED'
    message: string
    actions: Array<'retry' | 'reload' | 'save-as'> | readonly ('retry' | 'reload' | 'save-as')[]
  }
>

function fileNameOf(filePath: string): string {
  return basename(filePath.replaceAll('\\', '/'))
}
