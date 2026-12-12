import { describe, expect, it, vi } from 'vitest'
import {
  isExactCurrentSender,
  routeDocsSessionState,
  validateDocsWriteSender,
} from '../src/main/docs-session-state'

function sender(id: number, destroyed = false) {
  const mainFrame = { id: `frame-${id}` }
  return { id, mainFrame, isDestroyed: () => destroyed }
}

describe('routeDocsSessionState', () => {
  it('accepts close results only from the exact live current sender and its main frame', () => {
    const current = sender(6)
    expect(
      isExactCurrentSender(
        { sender: current, senderFrame: current.mainFrame },
        current,
      ),
    ).toBe(true)

    expect(
      isExactCurrentSender(
        { sender: sender(6), senderFrame: current.mainFrame },
        current,
      ),
    ).toBe(false)
    expect(
      isExactCurrentSender(
        { sender: current, senderFrame: { id: 'subframe' } },
        current,
      ),
    ).toBe(false)
    const destroyed = sender(6, true)
    expect(
      isExactCurrentSender(
        { sender: destroyed, senderFrame: destroyed.mainFrame },
        destroyed,
      ),
    ).toBe(false)
  })

  it('binds a strictly decoded primitive state to the exact current sender and main frame', () => {
    const current = sender(7)
    const onSessionState = vi.fn()
    const onDiagnostic = vi.fn()

    const routed = routeDocsSessionState(
      { sender: current, senderFrame: current.mainFrame },
      { dirty: true, readOnly: false, filePath: 'report.docx' },
      current,
      { onSessionState, onDiagnostic },
    )

    expect(routed).toBe(true)
    expect(onSessionState).toHaveBeenCalledWith(7, {
      dirty: true,
      readOnly: false,
      filePath: 'report.docx',
    })
    expect(onDiagnostic).not.toHaveBeenCalled()
  })

  it('ignores wrong, destroyed, replaced-frame, and replaced-webContents senders', () => {
    const current = sender(7)
    const wrong = sender(8)
    const destroyed = sender(7, true)
    const onSessionState = vi.fn()
    const callbacks = { onSessionState, onDiagnostic: vi.fn() }
    const state = { dirty: true, readOnly: false }

    expect(
      routeDocsSessionState(
        { sender: wrong, senderFrame: wrong.mainFrame },
        state,
        current,
        callbacks,
      ),
    ).toBe(false)
    expect(
      routeDocsSessionState(
        { sender: destroyed, senderFrame: destroyed.mainFrame },
        state,
        destroyed,
        callbacks,
      ),
    ).toBe(false)
    expect(
      routeDocsSessionState(
        { sender: current, senderFrame: { id: 'replaced-frame' } },
        state,
        current,
        callbacks,
      ),
    ).toBe(false)
    expect(
      routeDocsSessionState(
        { sender: sender(7), senderFrame: current.mainFrame },
        state,
        current,
        callbacks,
      ),
    ).toBe(false)
    expect(onSessionState).not.toHaveBeenCalled()
  })

  it('reports a sanitized diagnostic for an invalid current-sender payload', () => {
    const current = sender(9)
    const onDiagnostic = vi.fn()
    const secret = 'SECRET_DOCUMENT_TEXT'

    const routed = routeDocsSessionState(
      { sender: current, senderFrame: current.mainFrame },
      { dirty: true, readOnly: false, text: secret },
      current,
      { onSessionState: vi.fn(), onDiagnostic },
    )

    expect(routed).toBe(false)
    expect(onDiagnostic).toHaveBeenCalledOnce()
    expect(onDiagnostic.mock.calls[0]?.[0]).toBe(9)
    expect(JSON.stringify(onDiagnostic.mock.calls[0]?.[1])).not.toContain(secret)
  })

  it.each([
    ['save', 'save'],
    ['save-as', 'save-as'],
    ['save-new', 'save-as'],
    ['write-recovery', 'recover'],
  ] as const)(
    'returns structured SESSION_STALE for a non-current %s write sender',
    (_endpoint, operation) => {
      const current = sender(10)
      const replaced = sender(10)
      const result = validateDocsWriteSender(
        { sender: replaced, senderFrame: replaced.mainFrame },
        current,
        operation,
      )
      expect(result.status).toBe('failed')
      if (result.status === 'failed') {
        expect(result.error).toMatchObject({
          code: 'SESSION_STALE',
          operation,
          stage: 'route',
          targetChanged: false,
        })
      }
    },
  )
})
