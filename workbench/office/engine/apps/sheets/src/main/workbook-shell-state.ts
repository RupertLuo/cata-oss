import { isProxy } from 'node:util/types'

import type { OfficeSessionState } from '@genoffice/office-runtime'

export interface PendingEditsReport {
  readonly count: number
  readonly sessionId: string
}

export function parsePendingEditsReport(input: unknown): PendingEditsReport {
  if (
    typeof input !== 'object' ||
    input === null ||
    isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype
  ) {
    throw new Error('Invalid pending edits report.')
  }
  const descriptors = Object.getOwnPropertyDescriptors(input)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== 2 || !keys.includes('count') || !keys.includes('sessionId')) {
    throw new Error('Invalid pending edits report.')
  }
  const count = primitiveValue(descriptors.count)
  const sessionId = primitiveValue(descriptors.sessionId)
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    typeof sessionId !== 'string' ||
    !UUID_PATTERN.test(sessionId)
  ) {
    throw new Error('Invalid pending edits report.')
  }
  return { count, sessionId }
}

export function workbookShellState(input: {
  readonly report: PendingEditsReport
  readonly currentSessionId: string | undefined
  readonly hydrated: boolean
  readonly filePath: string | undefined
  readonly readOnly: boolean
  readonly restartState: 'ready' | 'restarting' | 'failed'
}): OfficeSessionState | null {
  if (!input.hydrated || input.report.sessionId !== input.currentSessionId) return null
  return {
    dirty: input.report.count > 0,
    readOnly: input.readOnly || input.restartState !== 'ready',
    ...(input.filePath === undefined ? {} : { filePath: input.filePath }),
  }
}

export function isCurrentRendererFrame<T extends object>(
  expected: T,
  actual: object,
  destroyed: boolean,
): boolean {
  return !destroyed && expected === actual
}

function primitiveValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) return undefined
  return descriptor.value
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
