import { describe, expect, it } from 'vitest'

import {
  SessionGenerationLedger,
  SessionLifecycleRegistry,
  commitSaveSessions,
  isExactMainFrame,
  rendererRestartPreviousId,
  rendererHydrationRetrySnapshot,
} from '../src/main/sidecar-session-lifecycle'

describe('exact sheets renderer frame', () => {
  it('accepts only the registered webContents main frame and rejects a real subframe mock', () => {
    const mainFrame = { routingId: 1 }
    const subframe = { routingId: 2 }
    const sender = { isDestroyed: () => false, mainFrame }

    expect(isExactMainFrame(sender, sender, mainFrame)).toBe(true)
    expect(isExactMainFrame(sender, sender, subframe)).toBe(false)
    expect(isExactMainFrame(sender, { isDestroyed: () => false, mainFrame }, mainFrame)).toBe(false)
    expect(isExactMainFrame(sender, { isDestroyed: () => true, mainFrame }, mainFrame)).toBe(false)
  })
})

describe('sidecar session lifecycle registry', () => {
  it('retains retired ids after the tab registry that owned them is destroyed', () => {
    const ledger = new SessionGenerationLedger()
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerLive('old', { path: 'book.xlsx' })
    registry.takeForClose('old')
    ledger.remember(registry.retiredSessionIds)

    expect(ledger.has('old')).toBe(true)
    expect(ledger.snapshot()).toEqual(new Set(['old']))
  })

  it('inventories live/current/transient sessions explicitly', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerLive('live-a', { path: 'a.xlsx' })
    registry.registerLive('live-b', { path: 'b.xlsx' })
    registry.registerTransient('candidate', { path: 'candidate.tmp.xlsx' })
    registry.setCurrent('live-b')

    const snapshot = registry.recoverySnapshot()

    expect(snapshot.currentSessionId).toBe('live-b')
    expect([...snapshot.sessions.keys()]).toEqual(['live-a', 'live-b', 'candidate'])
    expect([...snapshot.transientSessionIds]).toEqual(['candidate'])
  })

  it('atomically swaps a save/recovery generation and makes late old closes stale', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerLive('old-current', { path: 'book.xlsx' })
    registry.registerTransient('old-candidate', { path: 'candidate.tmp.xlsx' })
    registry.setCurrent('old-current')

    registry.replaceGeneration({
      sessions: new Map([['fresh-current', { path: 'book.xlsx' }]]),
      currentSessionId: 'fresh-current',
    })

    expect(registry.currentSessionId).toBe('fresh-current')
    expect(registry.resolve('fresh-current')).toEqual({
      status: 'live',
      session: { path: 'book.xlsx' },
    })
    expect(registry.resolve('old-current')).toEqual({ status: 'stale' })
    expect(registry.resolve('old-candidate')).toEqual({ status: 'stale' })
    expect(registry.takeForClose('old-current')).toEqual({ status: 'stale' })
    expect([...registry.sessions.keys()]).toEqual(['fresh-current'])
  })

  it('never exposes a transient session to renderer routing or restart events', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerTransient('candidate', { path: 'candidate.tmp.xlsx' })

    expect(registry.resolve('candidate')).toEqual({ status: 'transient' })
    expect(registry.currentRestartSession()).toBeUndefined()
    expect(registry.takeForClose('candidate')).toEqual({
      status: 'close',
      session: { path: 'candidate.tmp.xlsx' },
    })
    expect(registry.resolve('candidate')).toEqual({ status: 'stale' })
  })

  it('promotes an explicitly registered transient session without changing its identity', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerTransient('candidate', { path: 'candidate.tmp.xlsx' })

    ;(
      registry as SessionLifecycleRegistry<{ path: string }> & {
        promoteTransient(sessionId: string): void
      }
    ).promoteTransient?.('candidate')

    expect(registry.resolve('candidate')).toEqual({
      status: 'live',
      session: { path: 'candidate.tmp.xlsx' },
    })
  })

  it('quiesces recovery until old-generation operations finish and rejects late commits', async () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>() as SessionLifecycleRegistry<{
      path: string
    }> & {
      beginOperation(): { readonly generation: number; release(): void }
      quiesce(): Promise<void>
      isOperationCurrent(operation: { readonly generation: number }): boolean
      advanceGeneration(): void
    }
    const oldOperation = registry.beginOperation?.()
    expect(oldOperation).toBeDefined()

    let quiesced = false
    const quiesce = registry.quiesce?.().then(() => {
      quiesced = true
    })
    await Promise.resolve()
    expect(quiesced).toBe(false)

    oldOperation?.release()
    await quiesce
    expect(quiesced).toBe(true)
    expect(registry.isOperationCurrent?.(oldOperation!)).toBe(true)

    registry.advanceGeneration?.()
    expect(registry.isOperationCurrent?.(oldOperation!)).toBe(false)
    expect(() => registry.beginOperation?.()).not.toThrow()
  })

  it('commits a save final swap while preserving sibling live sessions', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerLive('old-current', { path: 'book.xlsx' })
    registry.registerLive('sibling', { path: 'other.xlsx' })
    registry.setCurrent('old-current')

    registry.commitSessions({
      sessions: new Map([
        ['fresh-current', { path: 'book.xlsx' }],
        ['sibling', { path: 'other.xlsx' }],
      ]),
      currentSessionId: 'fresh-current',
    })

    expect(registry.resolve('old-current')).toEqual({ status: 'stale' })
    expect(registry.resolve('sibling')).toEqual({
      status: 'live',
      session: { path: 'other.xlsx' },
    })
    expect(registry.currentSessionId).toBe('fresh-current')
  })

  it('commits Task3 pendingReload metadata after a committed reload failure', () => {
    const registry = new SessionLifecycleRegistry<{ path: string; pendingReload?: boolean }>()
    registry.registerLive('old-current', { path: 'book.xlsx' })
    registry.setCurrent('old-current')
    const transactionSessions = new Map([
      ['old-current', { path: 'book.xlsx', pendingReload: true }],
    ])

    commitSaveSessions({
      registry,
      transactionSessions,
      requestedSessionId: 'old-current',
      result: { status: 'failed', error: { targetChanged: true } },
    })

    expect(registry.currentSessionId).toBe('old-current')
    expect(registry.resolve('old-current')).toEqual({
      status: 'live',
      session: { path: 'book.xlsx', pendingReload: true },
    })
  })

  it('turns a renderer hydration failure back into an old-id retry snapshot', () => {
    const registry = new SessionLifecycleRegistry<{ path: string }>()
    registry.registerLive('fresh-current', { path: 'book.xlsx' })
    registry.registerLive('fresh-sibling', { path: 'other.xlsx' })
    registry.setCurrent('fresh-current')

    const failed = registry.failHydration('old-current', 'fresh-current')

    expect(failed.currentSessionId).toBe('old-current')
    expect([...failed.sessions]).toEqual([
      ['fresh-sibling', { path: 'other.xlsx' }],
      ['old-current', { path: 'book.xlsx' }],
    ])
    expect(registry.sessions.size).toBe(0)
    expect(registry.resolve('fresh-current')).toEqual({ status: 'stale' })
  })

  it('keeps the renderer old id stable across consecutive pre-hydration sidecar exits', () => {
    expect(rendererRestartPreviousId('old-renderer', 'fresh-generation-1')).toBe('old-renderer')
    expect(rendererRestartPreviousId(undefined, 'fresh-generation-1')).toBe('fresh-generation-1')
  })

  it('preserves pre-recovery pendingReload metadata under the renderer id', () => {
    const pendingReload = { targetPath: 'committed.xlsx', operation: 'save' as const }
    const retry = rendererHydrationRetrySnapshot({
      sessions: new Map([
        ['fresh-before-crash', { path: 'temp.xlsx', pendingReload }],
        ['sibling', { path: 'other.xlsx' }],
      ]),
      currentSessionId: 'fresh-before-crash',
      rendererSessionId: 'old-renderer',
    })

    expect(retry.currentSessionId).toBe('old-renderer')
    expect(retry.sessions.get('old-renderer')).toEqual({ path: 'temp.xlsx', pendingReload })
    expect(retry.sessions.has('fresh-before-crash')).toBe(false)
    expect(retry.sessions.get('sibling')).toEqual({ path: 'other.xlsx' })
  })
})
