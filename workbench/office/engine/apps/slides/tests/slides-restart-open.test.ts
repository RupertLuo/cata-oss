import { describe, expect, it, vi } from 'vitest'

import {
  resolveSlidesRestartOpen,
  restoreRetainedSlidesSession,
} from '../src/main/slides-restart-open'

interface TestOpenResult {
  path: string
  readOnly: boolean
  dirty: boolean
  recovered: boolean
  marker: 'preferred' | 'retained'
}

const retained: TestOpenResult = {
  path: '/decks/report.pptx',
  readOnly: true,
  dirty: true,
  recovered: true,
  marker: 'retained',
}

describe('Slides restart open fallback', () => {
  it('reinstalls the exact retained session after a preferred open partially replaces it', () => {
    const retainedSession = { opened: 'edited-main-session' }
    const sessions = new Map<number, { opened: string }>([
      [7, { opened: 'partial-preferred-session' }],
    ])

    const result = restoreRetainedSlidesSession(sessions, 7, retainedSession, () => retained)

    expect(result).toBe(retained)
    expect(sessions.get(7)).toBe(retainedSession)
  })

  it('prefers a successful disk/recovery reopen over the retained session', async () => {
    const preferred: TestOpenResult = {
      path: '/decks/report.pptx',
      readOnly: false,
      dirty: true,
      recovered: true,
      marker: 'preferred',
    }
    const openRetained = vi.fn(() => retained)

    await expect(
      resolveSlidesRestartOpen({
        openPreferred: vi.fn(async () => preferred),
        openRetained,
      }),
    ).resolves.toEqual({ source: 'preferred', result: preferred })
    expect(openRetained).not.toHaveBeenCalled()
  })

  it.each(['corrupt source', 'corrupt recovery'])(
    'falls back to the complete retained result when %s returns null',
    async () => {
      await expect(
        resolveSlidesRestartOpen({
          openPreferred: vi.fn(async () => null),
          openRetained: vi.fn(() => retained),
        }),
      ).resolves.toEqual({ source: 'retained', result: retained })
    },
  )

  it.each(['read failure', 'open failure'])(
    'falls back to the complete retained result when preferred %s throws',
    async () => {
      const failure = Object.assign(new Error('restart reopen failed'), { code: 'EIO' })
      const onPreferredError = vi.fn()

      await expect(
        resolveSlidesRestartOpen({
          openPreferred: vi.fn(async () => Promise.reject(failure)),
          openRetained: vi.fn(() => retained),
          onPreferredError,
        }),
      ).resolves.toEqual({ source: 'retained', result: retained })
      expect(onPreferredError).toHaveBeenCalledWith(failure)
    },
  )

  it('keeps fallback authoritative when preferred-error reporting throws', async () => {
    await expect(
      resolveSlidesRestartOpen({
        openPreferred: vi.fn(async () => Promise.reject(new Error('read failed'))),
        openRetained: vi.fn(() => retained),
        onPreferredError: vi.fn(() => {
          throw new Error('diagnostic callback failed')
        }),
      }),
    ).resolves.toEqual({ source: 'retained', result: retained })
  })
})
