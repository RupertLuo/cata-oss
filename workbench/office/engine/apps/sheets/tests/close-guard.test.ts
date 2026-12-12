/**
 * On SIGTERM the close prompt resolved to its default button ("Save")
 * with nobody answering, so a restart / installer / killall silently overwrote the
 * user's original workbook. The guard must proceed without writing while the app is
 * shutting down — unsaved work is covered by the periodic recovery copy.
 */
import { describe, expect, it } from 'vitest'
import { closeGuardDecision } from '../src/main/close-guard'
import {
  isCurrentRendererFrame,
  parsePendingEditsReport,
  workbookShellState,
} from '../src/main/workbook-shell-state'

describe('closeGuardDecision', () => {
  it('prompts only when there are pending edits and the app is staying up', () => {
    expect(closeGuardDecision({ pendingEdits: 3, destroyed: false, shuttingDown: false })).toBe(
      'prompt',
    )
  })

  it('never prompts (and so never saves) while shutting down', () => {
    expect(closeGuardDecision({ pendingEdits: 3, destroyed: false, shuttingDown: true })).toBe(
      'proceed',
    )
  })

  it('a clean workbook or a dead renderer just proceeds', () => {
    expect(closeGuardDecision({ pendingEdits: 0, destroyed: false, shuttingDown: false })).toBe(
      'proceed',
    )
    expect(closeGuardDecision({ pendingEdits: 5, destroyed: true, shuttingDown: false })).toBe(
      'proceed',
    )
  })

  it('shutdown wins over every other input', () => {
    for (const pendingEdits of [0, 1, 9999]) {
      for (const destroyed of [false, true]) {
        expect(closeGuardDecision({ pendingEdits, destroyed, shuttingDown: true })).toBe('proceed')
      }
    }
  })
})

describe('workbook Shell state', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111'

  it.each([
    [0, false],
    [3, true],
  ] as const)(
    'publishes pending count %s as dirty=%s using only primitive state',
    (count, dirty) => {
      const report = parsePendingEditsReport({ count, sessionId })
      const state = workbookShellState({
        report,
        currentSessionId: sessionId,
        hydrated: true,
        filePath: 'C:\\workbooks\\report.xlsx',
        readOnly: false,
        restartState: 'ready',
      })

      expect(state).toEqual({
        dirty,
        readOnly: false,
        filePath: 'C:\\workbooks\\report.xlsx',
      })
      expect(Object.keys(state!)).toEqual(['dirty', 'readOnly', 'filePath'])
    },
  )

  it('ignores old-session and pre-hydration clean reports', () => {
    const clean = parsePendingEditsReport({ count: 0, sessionId })
    expect(
      workbookShellState({
        report: clean,
        currentSessionId: '22222222-2222-4222-8222-222222222222',
        hydrated: true,
        filePath: '/tmp/report.xlsx',
        readOnly: false,
        restartState: 'ready',
      }),
    ).toBeNull()
    expect(
      workbookShellState({
        report: clean,
        currentSessionId: sessionId,
        hydrated: false,
        filePath: '/tmp/report.xlsx',
        readOnly: false,
        restartState: 'restarting',
      }),
    ).toBeNull()
  })

  it('keeps dirty sessions read-only while pending reload or restart failure is active', () => {
    const report = parsePendingEditsReport({ count: 2, sessionId })
    expect(
      workbookShellState({
        report,
        currentSessionId: sessionId,
        hydrated: true,
        filePath: '/tmp/report.xlsx',
        readOnly: true,
        restartState: 'failed',
      }),
    ).toMatchObject({ dirty: true, readOnly: true })
  })

  it('rejects fractional counts and proxies without invoking traps', () => {
    expect(() => parsePendingEditsReport({ count: 0.5, sessionId })).toThrow()
    let trapCalls = 0
    const report = new Proxy(
      { count: 1, sessionId },
      {
        get: (target, property, receiver) => {
          trapCalls += 1
          return Reflect.get(target, property, receiver)
        },
        getPrototypeOf: (target) => {
          trapCalls += 1
          return Reflect.getPrototypeOf(target)
        },
      },
    )
    expect(() => parsePendingEditsReport(report)).toThrow()
    expect(trapCalls).toBe(0)
  })

  it('accepts events only from the exact current live renderer frame', () => {
    const current = {}
    expect(isCurrentRendererFrame(current, current, false)).toBe(true)
    expect(isCurrentRendererFrame(current, {}, false)).toBe(false)
    expect(isCurrentRendererFrame(current, current, true)).toBe(false)
  })
})
