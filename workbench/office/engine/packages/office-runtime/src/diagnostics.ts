import type {
  OfficeDiagnostic,
  OfficeDiagnosticCode,
  OfficeErrorStage,
  OfficeOperation,
  OfficeRecoveryAction,
} from './types'

export interface MakeDiagnosticInput extends Omit<OfficeDiagnostic, 'id' | 'context'> {
  context?: OfficeDiagnostic['context']
}

export interface UnknownDiagnosticContext {
  module: OfficeDiagnostic['module']
  operation: OfficeOperation
  stage: OfficeErrorStage
  message: string
  fileName?: string
  sessionId?: string
  actions?: OfficeRecoveryAction[]
}

type DiagnosticContext = OfficeDiagnostic['context']
type DiagnosticContextSource = {
  [Key in keyof DiagnosticContext]?: DiagnosticContext[Key] | undefined
}

export function makeDiagnostic(input: MakeDiagnosticInput): OfficeDiagnostic {
  const context = input.context

  return {
    id: globalThis.crypto.randomUUID(),
    code: input.code,
    severity: input.severity,
    module: input.module,
    operation: input.operation,
    stage: input.stage,
    message: input.message,
    ...(input.technicalDetail === undefined ? {} : { technicalDetail: input.technicalDetail }),
    recoverable: input.recoverable,
    actions: [...input.actions],
    ...(input.targetChanged === undefined ? {} : { targetChanged: input.targetChanged }),
    context: definedDiagnosticContext(context),
  }
}

export function diagnosticFromUnknown(
  error: unknown,
  context: UnknownDiagnosticContext,
): OfficeDiagnostic {
  const osCode = readStringProperty(error, 'code')
  const technicalDetail = technicalDetailFromUnknown(error)
  const { stage } = context
  const actions = [...(context.actions ?? [])]
  const code: OfficeDiagnosticCode =
    osCode === 'ENOENT'
      ? 'FILE_NOT_FOUND'
      : osCode === 'ENOSPC' || osCode === 'EDQUOT'
        ? 'DISK_FULL'
        : osCode === 'EBUSY'
          ? 'FILE_LOCKED'
          : (osCode === 'EPERM' || osCode === 'EACCES') && stage === 'replace-target'
            ? 'SAVE_REPLACE_FAILED'
            : osCode === 'EPERM' || osCode === 'EACCES'
              ? 'FILE_ACCESS_DENIED'
              : 'INTERNAL_ERROR'

  return makeDiagnostic({
    code,
    severity: 'error',
    module: context.module,
    operation: context.operation,
    stage: context.stage,
    message: context.message,
    ...(technicalDetail === undefined ? {} : { technicalDetail }),
    recoverable: actions.length > 0,
    actions,
    context: definedDiagnosticContext({
      sessionId: context.sessionId,
      fileName: context.fileName,
      osCode,
    }),
  })
}

function definedDiagnosticContext(context: DiagnosticContextSource | undefined): DiagnosticContext {
  const result: DiagnosticContext = {}

  if (context?.sessionId !== undefined) result.sessionId = context.sessionId
  if (context?.fileName !== undefined) result.fileName = context.fileName
  if (context?.extension !== undefined) result.extension = context.extension
  if (context?.packagePart !== undefined) result.packagePart = context.packagePart
  if (context?.causeCode !== undefined) result.causeCode = context.causeCode
  if (context?.osCode !== undefined) result.osCode = context.osCode
  if (context?.sidecarCode !== undefined) result.sidecarCode = context.sidecarCode
  if (context?.sidecarRequestId !== undefined) {
    result.sidecarRequestId = context.sidecarRequestId
  }
  if (context?.exitCode !== undefined) result.exitCode = context.exitCode
  if (context?.signal !== undefined) result.signal = context.signal

  return result
}

function readStringProperty(value: unknown, property: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined

  const propertyValue = (value as Record<string, unknown>)[property]
  return typeof propertyValue === 'string' ? propertyValue : undefined
}

function technicalDetailFromUnknown(error: unknown): string | undefined {
  const name = readStringProperty(error, 'name')
  const message = readStringProperty(error, 'message')
  const stack = readStringProperty(error, 'stack')
  const detail = [name, message, stack].filter((value): value is string => value !== undefined)

  return detail.length > 0 ? detail.join('\n') : undefined
}
