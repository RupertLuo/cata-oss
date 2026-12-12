import {
  failed,
  makeDiagnostic,
  success,
  type OfficeHostCallbacks,
  type OfficeOperation,
  type OfficeResult,
} from '@genoffice/office-runtime'
import { decodeDocsSessionState } from './strict-ipc'

export interface DocsSessionSender {
  id: number
  mainFrame: unknown
  isDestroyed(): boolean
}

export interface DocsSessionStateEvent {
  sender: DocsSessionSender
  senderFrame: unknown
}

export function isExactCurrentSender(
  event: DocsSessionStateEvent,
  currentSender: DocsSessionSender | undefined,
): boolean {
  return (
    currentSender !== undefined &&
    event.sender === currentSender &&
    !event.sender.isDestroyed() &&
    event.senderFrame === event.sender.mainFrame
  )
}

export function validateDocsWriteSender(
  event: DocsSessionStateEvent,
  currentSender: DocsSessionSender | undefined,
  operation: Extract<OfficeOperation, 'save' | 'save-as' | 'recover'>,
): OfficeResult<void> {
  if (isExactCurrentSender(event, currentSender)) return success(undefined)
  return failed(
    makeDiagnostic({
      code: 'SESSION_STALE',
      severity: 'error',
      module: 'docs',
      operation,
      stage: 'route',
      message: 'The document write request came from a stale renderer session.',
      recoverable: false,
      actions: [],
      targetChanged: false,
      context: {},
    }),
  )
}

export function routeDocsSessionState(
  event: DocsSessionStateEvent,
  payload: unknown,
  currentSender: DocsSessionSender | undefined,
  callbacks: OfficeHostCallbacks | undefined,
): boolean {
  if (!isExactCurrentSender(event, currentSender)) return false
  const decoded = decodeDocsSessionState(payload)
  if (decoded.status !== 'success') {
    if (decoded.status === 'failed') callbacks?.onDiagnostic(event.sender.id, decoded.error)
    return false
  }
  callbacks?.onSessionState(event.sender.id, decoded.value)
  return true
}
