import { types } from 'node:util'
import { posix, win32 } from 'node:path'
import {
  failed,
  makeDiagnostic,
  success,
  type OfficeOperation,
  type OfficeResult,
  type OfficeSessionState,
} from '@genoffice/office-runtime'

export interface DocsSaveRequest {
  path: string
  data: ArrayBuffer
  auto?: boolean
  overwriteExternal?: boolean
}

export interface NamedSaveRequest {
  defaultName: string
  data: ArrayBuffer
  previousPath?: string
}

export interface RecoveryWriteRequest {
  path: string
  data: ArrayBuffer
  token: string
}

export interface RecoveryBuildRequest {
  path: string
}

function ipcFailure<T>(operation: OfficeOperation): OfficeResult<T> {
  return failed(
    makeDiagnostic({
      code: 'IPC_VALIDATION_FAILED',
      severity: 'error',
      module: 'docs',
      operation,
      stage: 'route',
      message: 'The document request was rejected.',
      recoverable: false,
      actions: [],
      context: {},
    }),
  )
}

function strictRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => typeof key !== 'string' || !allowedKeys.has(key))) return undefined
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const key of keys as string[]) {
    const descriptor = descriptors[key]
    if (!descriptor?.enumerable || !('value' in descriptor)) return undefined
  }
  return Object.fromEntries(keys.map((key) => [key, descriptors[key as string]!.value]))
}

export function decodeDocsSaveRequest(value: unknown): OfficeResult<DocsSaveRequest> {
  const record = strictRecord(value, new Set(['path', 'data', 'auto', 'overwriteExternal']))
  if (
    record === undefined ||
    typeof record.path !== 'string' ||
    record.path.length === 0 ||
    !(record.data instanceof ArrayBuffer) ||
    (record.auto !== undefined && typeof record.auto !== 'boolean') ||
    (record.overwriteExternal !== undefined && typeof record.overwriteExternal !== 'boolean') ||
    (record.auto === true && record.overwriteExternal === true)
  ) {
    return ipcFailure('save')
  }
  return success({
    path: record.path,
    data: record.data,
    ...(record.auto === undefined ? {} : { auto: record.auto }),
    ...(record.overwriteExternal === undefined
      ? {}
      : { overwriteExternal: record.overwriteExternal }),
  })
}

export function decodeNamedSaveRequest(
  value: unknown,
  operation: 'save' | 'save-as',
): OfficeResult<NamedSaveRequest> {
  const record = strictRecord(value, new Set(['defaultName', 'data', 'previousPath']))
  if (
    record === undefined ||
    typeof record.defaultName !== 'string' ||
    record.defaultName.length === 0 ||
    !isPortableBaseName(record.defaultName) ||
    !(record.data instanceof ArrayBuffer) ||
    (record.previousPath !== undefined &&
      (typeof record.previousPath !== 'string' || record.previousPath.length === 0))
  ) {
    return ipcFailure(operation)
  }
  return success({
    defaultName: record.defaultName,
    data: record.data,
    ...(record.previousPath === undefined ? {} : { previousPath: record.previousPath }),
  })
}

export function decodeRecoveryBuildRequest(value: unknown): OfficeResult<RecoveryBuildRequest> {
  const record = strictRecord(value, new Set(['path']))
  if (record === undefined || typeof record.path !== 'string' || record.path.length === 0) {
    return ipcFailure('recover')
  }
  return success({ path: record.path })
}

export function decodeRecoveryWriteRequest(value: unknown): OfficeResult<RecoveryWriteRequest> {
  const record = strictRecord(value, new Set(['path', 'data', 'token']))
  if (
    record === undefined ||
    typeof record.path !== 'string' ||
    record.path.length === 0 ||
    !(record.data instanceof ArrayBuffer) ||
    typeof record.token !== 'string' ||
    record.token.length === 0
  ) {
    return ipcFailure('recover')
  }
  return success({ path: record.path, data: record.data, token: record.token })
}

function isPortableBaseName(value: string): boolean {
  return (
    value !== '.' &&
    value !== '..' &&
    value === posix.basename(value) &&
    value === win32.basename(value)
  )
}

export function decodeDocsSessionState(value: unknown): OfficeResult<OfficeSessionState> {
  const record = strictRecord(value, new Set(['dirty', 'readOnly', 'filePath']))
  if (
    record === undefined ||
    typeof record.dirty !== 'boolean' ||
    typeof record.readOnly !== 'boolean' ||
    (record.filePath !== undefined && typeof record.filePath !== 'string')
  ) {
    return ipcFailure('render')
  }
  return success({
    dirty: record.dirty,
    readOnly: record.readOnly,
    ...(record.filePath === undefined ? {} : { filePath: record.filePath }),
  })
}
