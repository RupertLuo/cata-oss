import { describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import {
  recoverSidecarSessionGroups,
  selectRecoverableSessionGroups,
  type RecoverableSessionGroup,
} from '../src/main/sidecar-session-recovery'
import { safeHostCallback, safeTabSend } from '../src/main/safe-session-notify'
import {
  applyRendererSessionRestart,
  markRendererSessionRestartFailed,
} from '../src/renderer/session-restart'
import { createEditJournal, journalSize, recordSetRangeValues } from '../src/renderer/edit-journal'
import type { WorkbookFile } from '../src/shared/desktop-api'
import { SessionStaleError, sheetsDiagnostic } from '../src/main/sheets-diagnostics'

describe('sidecar session recovery', () => {
  it('routes Task3 pending reload through the committed-SHA transaction without regeneration', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )

    expect(source).toContain('if (session.pendingReload)')
    expect(source).toContain('targetPath: session.pendingReload.targetPath')
    expect(source).toContain('operation: session.pendingReload.operation')
    expect(source).toContain('Pending reload recovery must never regenerate a workbook.')
  })

  it('rechecks tab liveness after restart delivery and releases the retained fresh client', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const delivered = source.indexOf(
      'sendSessionEvent(entry, IPC_CHANNELS.sessionRestarted, rendererEvent)',
    )
    const livenessRecheck = source.indexOf('if (!isCurrentSheetsTab(entry))', delivered)
    const ownershipRelease = source.indexOf(
      'sidecarOwnership.release(entry.webContents.id)',
      livenessRecheck,
    )

    expect(delivered).toBeGreaterThan(-1)
    expect(livenessRecheck).toBeGreaterThan(delivered)
    expect(ownershipRelease).toBeGreaterThan(livenessRecheck)
  })

  it('registers each production recovery client as in-flight before reopening sessions', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const recoveryStart = source.indexOf('async function recoverExitedSidecar')
    const createClient = source.indexOf('createClient: () => {', recoveryStart)
    const acquire = source.indexOf('sidecarOwnership.acquireInFlight(client)', createClient)
    const reopen = source.indexOf('reopen: reopenRecoveredSession', createClient)

    expect(createClient).toBeGreaterThan(recoveryStart)
    expect(acquire).toBeGreaterThan(createClient)
    expect(acquire).toBeLessThan(reopen)
    expect(
      source.slice(recoveryStart, source.indexOf('async function retryFailedSheetsEntry')),
    ).not.toContain('freshClient.stop()')
  })

  it('maps permanently retired ids to a structured SESSION_STALE diagnostic', () => {
    expect(sheetsDiagnostic(new SessionStaleError(), 'open', 'route', {})).toMatchObject({
      code: 'SESSION_STALE',
      recoverable: true,
      actions: ['retry'],
    })
  })

  it('uses one fresh client, distinct session ids, and preserves group isolation', async () => {
    const failedClient = { stop: vi.fn() }
    const freshClient = { label: 'fresh' }
    const unaffectedClient = { label: 'unaffected' }
    const groups: RecoverableSessionGroup<string, object, { path: string; marker: string }>[] = [
      group('tab-a', failedClient, [session('11111111-1111-4111-8111-111111111111', 'a.xlsx')]),
      group('tab-b', failedClient, [session('22222222-2222-4222-8222-222222222222', 'b.xlsx')]),
      group('tab-c', unaffectedClient, [session('33333333-3333-4333-8333-333333333333', 'c.xlsx')]),
    ]
    const createClient = vi.fn(() => freshClient)

    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups,
      createClient,
      reopen: async (_client, previousSessionId, info) => ({
        file: workbookFile(nextId(previousSessionId), info.path),
        session: { ...info, marker: `fresh:${info.path}` },
      }),
    })

    expect(failedClient.stop).toHaveBeenCalledOnce()
    expect(createClient).toHaveBeenCalledOnce()
    expect(result.recovered.map((entry) => entry.key)).toEqual(['tab-a', 'tab-b'])
    expect(result.unaffected.map((entry) => entry.key)).toEqual(['tab-c'])
    expect(result.unaffected[0]?.client).toBe(unaffectedClient)
    for (const recovered of result.recovered) {
      expect(recovered.client).toBe(freshClient)
      expect(recovered.events).toHaveLength(1)
      expect(recovered.events[0]?.file.sessionId).not.toBe(recovered.events[0]?.previousSessionId)
      expect(recovered.sessions.has(recovered.events[0]!.previousSessionId)).toBe(false)
    }
  })

  it('fails one group atomically without orphaning successful siblings', async () => {
    const failedClient = { stop: vi.fn() }
    const closeFreshSession = vi.fn()
    const groups = [
      group('good', failedClient, [session('11111111-1111-4111-8111-111111111111', 'good.xlsx')]),
      group('bad', failedClient, [
        session('22222222-2222-4222-8222-222222222222', 'opened.xlsx'),
        session('33333333-3333-4333-8333-333333333333', 'fails.xlsx'),
      ]),
    ]

    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups,
      createClient: () => ({ label: 'fresh' }),
      reopen: async (_client, previousSessionId, info) => {
        if (info.path === 'fails.xlsx') throw new Error('private path must not escape')
        return {
          file: workbookFile(nextId(previousSessionId), info.path),
          session: { ...info, marker: 'fresh' },
        }
      },
      closeFreshSession,
    })

    expect(result.recovered.map((entry) => entry.key)).toEqual(['good'])
    expect(result.failed.map((entry) => entry.key)).toEqual(['bad'])
    expect(result.failed[0]?.sessions.size).toBe(0)
    expect(closeFreshSession).toHaveBeenCalledOnce()
    expect(JSON.stringify(result.failed[0]?.diagnostic)).not.toContain('private path')
  })

  it.each(['throw', 'reject'] as const)(
    'continues cleanup and sibling recovery after a cleanup %s',
    async (mode) => {
      const failedClient = { stop: vi.fn() }
      const freshClient = { label: 'fresh' }
      const closeFreshSession = vi.fn((_client: object, sessionId: string) => {
        if (sessionId === 'fresh-first') {
          const error = new Error('cleanup failed')
          if (mode === 'throw') throw error
          return Promise.reject(error)
        }
        return Promise.resolve()
      })

      const result = await recoverSidecarSessionGroups({
        failedClient,
        groups: [
          group('bad', failedClient, [
            session('first', 'first.xlsx'),
            session('second', 'second.xlsx'),
            session('fails', 'fails.xlsx'),
          ]),
          group('good', failedClient, [session('sibling', 'good.xlsx')]),
        ],
        createClient: () => freshClient,
        reopen: async (_client, previousSessionId, info) => {
          if (previousSessionId === 'fails') throw new Error('reopen failed')
          return {
            file: workbookFile(`fresh-${previousSessionId}`, info.path),
            session: { ...info, marker: 'fresh' },
          }
        },
        closeFreshSession,
      })

      expect(closeFreshSession.mock.calls).toEqual([
        [freshClient, 'fresh-first'],
        [freshClient, 'fresh-second'],
      ])
      expect(result.failed.map((entry) => entry.key)).toEqual(['bad'])
      expect(result.failed[0]?.sessions.size).toBe(0)
      expect(result.failed[0]?.diagnostic.code).toBe('SIDECAR_RECOVERY_FAILED')
      expect(result.recovered.map((entry) => entry.key)).toEqual(['good'])
      expect([...result.recovered[0]!.sessions.keys()]).toEqual(['fresh-sibling'])
    },
  )

  it('drops validation-only sessions without reopening them or emitting a phantom restart', async () => {
    const failedClient = { stop: vi.fn() }
    const current = session('11111111-1111-4111-8111-111111111111', 'live.xlsx')
    const transient = session('22222222-2222-4222-8222-222222222222', 'candidate.tmp.xlsx')
    const reopen = vi.fn(
      async (_client, previousSessionId: string, info: { path: string; marker: string }) => ({
        file: workbookFile(nextId(previousSessionId), info.path),
        session: { ...info, marker: 'fresh' },
      }),
    )
    const groups: RecoverableSessionGroup<string, object, { path: string; marker: string }>[] = [
      {
        key: 'tab-a',
        client: failedClient,
        sessions: new Map([current, transient]),
        currentSessionId: current[0],
        transientSessionIds: new Set([transient[0]]),
      },
    ]

    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups,
      createClient: () => ({ label: 'fresh' }),
      reopen,
    })

    expect(reopen).toHaveBeenCalledOnce()
    expect(reopen.mock.calls[0]?.[1]).toBe(current[0])
    expect(result.recovered[0]?.events).toHaveLength(1)
    expect(result.recovered[0]?.events[0]?.previousSessionId).toBe(current[0])
    expect([...result.recovered[0]!.sessions.values()].map((entry) => entry.path)).toEqual([
      'live.xlsx',
    ])
  })

  it('rejects duplicate fresh ids across tabs without closing the recovered sibling', async () => {
    const failedClient = { stop: vi.fn() }
    const duplicateId = '44444444-4444-4444-8444-444444444444'
    const closeFreshSession = vi.fn().mockResolvedValue(undefined)
    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups: [
        group('first', failedClient, [
          session('11111111-1111-4111-8111-111111111111', 'first.xlsx'),
        ]),
        group('second', failedClient, [
          session('22222222-2222-4222-8222-222222222222', 'second.xlsx'),
        ]),
      ],
      createClient: () => ({ label: 'fresh' }),
      reopen: async (_client, _previous, info) => ({
        file: workbookFile(duplicateId, info.path),
        session: { ...info, marker: 'fresh' },
      }),
      closeFreshSession,
    })

    expect(result.recovered.map((entry) => entry.key)).toEqual(['first'])
    expect(result.failed.map((entry) => entry.key)).toEqual(['second'])
    expect(closeFreshSession).not.toHaveBeenCalledWith(expect.anything(), duplicateId)
  })

  it('retries one failed tab without stopping the shared client used by recovered siblings', async () => {
    const sharedClient = { stop: vi.fn() }
    const result = await recoverSidecarSessionGroups({
      failedClient: sharedClient,
      groups: [
        group('retry-tab', sharedClient, [
          session('11111111-1111-4111-8111-111111111111', 'retry.xlsx'),
        ]),
      ],
      createClient: () => ({ label: 'dedicated-fresh' }),
      reopen: async (_client, previous, info) => ({
        file: workbookFile(nextId(previous), info.path),
        session: { ...info, marker: 'fresh' },
      }),
      stopFailedClient: false,
    })

    expect(sharedClient.stop).not.toHaveBeenCalled()
    expect(result.recovered).toHaveLength(1)
  })

  it('rejects a fresh id retired by any prior tab generation', async () => {
    const failedClient = { stop: vi.fn() }
    const retiredByOtherTab = '77777777-7777-4777-8777-777777777777'

    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups: [
        group('tab-a', failedClient, [session('11111111-1111-4111-8111-111111111111', 'a.xlsx')]),
      ],
      forbiddenSessionIds: new Set([retiredByOtherTab]),
      createClient: () => ({ label: 'fresh' }),
      reopen: async (_client, _previous, info) => ({
        file: workbookFile(retiredByOtherTab, info.path),
        session: { ...info, marker: 'fresh' },
      }),
    })

    expect(result.recovered).toHaveLength(0)
    expect(result.failed.map((entry) => entry.key)).toEqual(['tab-a'])
  })

  it('closes a tab fresh sessions when the tab is destroyed during reopen', async () => {
    const failedClient = { stop: vi.fn() }
    const closeFreshSession = vi.fn().mockResolvedValue(undefined)
    let alive = true
    const result = await recoverSidecarSessionGroups({
      failedClient,
      groups: [
        group('destroyed-tab', failedClient, [
          session('11111111-1111-4111-8111-111111111111', 'a.xlsx'),
        ]),
        group('sibling', failedClient, [session('22222222-2222-4222-8222-222222222222', 'b.xlsx')]),
      ],
      createClient: () => ({ label: 'fresh' }),
      reopen: async (_client, previous, info) => {
        const opened = {
          file: workbookFile(nextId(previous), info.path),
          session: { ...info, marker: 'fresh' },
        }
        if (info.path === 'a.xlsx') alive = false
        return opened
      },
      isGroupAlive: (key) => key !== 'destroyed-tab' || alive,
      closeFreshSession,
    })

    expect(closeFreshSession).toHaveBeenCalledWith(
      expect.anything(),
      '44444444-4444-4444-8444-444444444444',
    )
    expect(result.recovered.map((entry) => entry.key)).toEqual(['sibling'])
  })

  it('does not revive an already failed tab when its sibling shared client exits', () => {
    const sharedClient = { stop: vi.fn() }
    const groups = selectRecoverableSessionGroups(
      [
        { key: 'ready', client: sharedClient, restartState: 'ready' as const, sessions: new Map() },
        {
          key: 'failed',
          client: sharedClient,
          restartState: 'failed' as const,
          sessions: new Map(),
          failedRecoverySessions: new Map([['old', { path: 'preserved.xlsx', marker: 'old' }]]),
        },
      ],
      sharedClient,
    )

    expect(groups.map((entry) => entry.key)).toEqual(['ready'])
  })

  it('contains renderer and host callback failures without affecting recovery siblings', () => {
    const current = { value: true }
    const send = vi.fn(() => {
      throw new Error('renderer destroyed between check and send')
    })
    const callback = vi.fn(() => {
      throw new Error('host callback failure')
    })

    expect(
      safeTabSend({
        isCurrent: () => current.value,
        isDestroyed: () => false,
        send,
        channel: 'sheets:test',
        payload: { primitive: true },
      }),
    ).toBe(false)
    expect(safeHostCallback(callback, 1, { dirty: true, readOnly: true })).toBe(false)
  })
})

describe('renderer restart replay gate', () => {
  it('keeps the same journal and non-idempotent order exactly once', async () => {
    const journal = createEditJournal()
    journal.structuralOps.set('sheet-1', [
      { kind: 'insert-rows', index: 1, count: 1 },
      { kind: 'remove-cols', index: 3, count: 2 },
    ])
    recordSetRangeValues(journal, 'sheet-1', { 0: { 0: { v: 'edited' } } })
    const state = rendererState('11111111-1111-4111-8111-111111111111', journal)
    const seen = new Set<string>()
    const setEditable = vi.fn()
    const hydrate = vi.fn(async () => ({ commit: vi.fn(), rollback: vi.fn() }))
    const payload = {
      previousSessionId: state.file.sessionId,
      file: workbookFile('22222222-2222-4222-8222-222222222222', 'report.xlsx'),
    }

    const first = await applyRendererSessionRestart({ state, payload, seen, setEditable, hydrate })
    const duplicate = await applyRendererSessionRestart({
      state: first.state,
      payload,
      seen,
      setEditable,
      hydrate,
    })

    expect(first.status).toBe('installed')
    expect(duplicate.status).toBe('ignored')
    expect(first.state.editJournal).toBe(journal)
    expect(first.state.editJournal.structuralOps.get('sheet-1')).toEqual([
      { kind: 'insert-rows', index: 1, count: 1 },
      { kind: 'remove-cols', index: 3, count: 2 },
    ])
    expect(hydrate).toHaveBeenCalledOnce()
    expect(setEditable.mock.calls).toEqual([[false], [true]])
  })

  it('keeps the old state, journal, dirty count, and read-only gate when hydration fails', async () => {
    const journal = createEditJournal()
    recordSetRangeValues(journal, 'sheet-1', { 0: { 0: { v: 'edited' } } })
    const state = rendererState('11111111-1111-4111-8111-111111111111', journal)
    const setEditable = vi.fn()

    const result = await applyRendererSessionRestart({
      state,
      payload: {
        previousSessionId: state.file.sessionId,
        file: workbookFile('22222222-2222-4222-8222-222222222222', 'report.xlsx'),
      },
      seen: new Set(),
      setEditable,
      hydrate: async () => ({
        commit: () => {
          throw new Error('replay failed')
        },
        rollback: vi.fn(),
      }),
    })

    expect(result.status).toBe('failed')
    expect(result.state.editJournal).toBe(journal)
    expect(result.state.file.sessionId).toBe(state.file.sessionId)
    expect(result.state.restartState).toBe('failed')
    expect(journalSize(result.state.editJournal)).toBe(1)
    expect(setEditable).toHaveBeenLastCalledWith(false)
  })

  it('ignores late/out-of-order old ids and marks explicit failures read-only', async () => {
    const state = rendererState('22222222-2222-4222-8222-222222222222', createEditJournal())
    const setEditable = vi.fn()
    const late = await applyRendererSessionRestart({
      state,
      payload: {
        previousSessionId: '11111111-1111-4111-8111-111111111111',
        file: workbookFile('33333333-3333-4333-8333-333333333333', 'late.xlsx'),
      },
      seen: new Set(),
      setEditable,
      hydrate: vi.fn(async () => ({ commit: vi.fn(), rollback: vi.fn() })),
    })
    const failed = markRendererSessionRestartFailed(state, state.file.sessionId, setEditable)

    expect(late.status).toBe('ignored')
    expect(failed.restartState).toBe('failed')
    expect(failed.editJournal).toBe(state.editJournal)
    expect(setEditable).toHaveBeenCalledWith(false)
  })

  it('rolls back a partially applied non-idempotent replay before retrying once', async () => {
    const journal = createEditJournal()
    journal.structuralOps.set('sheet-1', [{ kind: 'insert-rows', index: 1, count: 1 }])
    const state = rendererState('11111111-1111-4111-8111-111111111111', journal)
    const visibleStructuralOps: string[] = []
    const payload = {
      previousSessionId: state.file.sessionId,
      file: workbookFile('22222222-2222-4222-8222-222222222222', 'report.xlsx'),
    }
    const seen = new Set<string>()
    const failed = await applyRendererSessionRestart({
      state,
      payload,
      seen,
      setEditable: vi.fn(),
      hydrate: async () => ({
        commit: () => {
          visibleStructuralOps.push('insert-row')
          throw new Error('partial replay')
        },
        rollback: () => {
          visibleStructuralOps.pop()
        },
      }),
    })
    const retried = await applyRendererSessionRestart({
      state: failed.state,
      payload,
      seen,
      setEditable: vi.fn(),
      hydrate: async () => ({
        commit: () => {
          visibleStructuralOps.push('insert-row')
        },
        rollback: () => {
          visibleStructuralOps.pop()
        },
      }),
    })

    expect(failed.status).toBe('failed')
    expect(retried.status).toBe('installed')
    expect(visibleStructuralOps).toEqual(['insert-row'])
    expect(seen).toEqual(new Set([payload.previousSessionId]))
  })
})

function group(
  key: string,
  client: object,
  entries: Array<readonly [string, { path: string; marker: string }]>,
): RecoverableSessionGroup<string, object, { path: string; marker: string }> {
  const currentSessionId = entries[0]?.[0]
  return {
    key,
    client,
    sessions: new Map(entries),
    ...(currentSessionId === undefined ? {} : { currentSessionId }),
  }
}

function session(id: string, path: string) {
  return [id, { path, marker: 'old' }] as const
}

function nextId(previous: string): string {
  return previous.startsWith('1')
    ? '44444444-4444-4444-8444-444444444444'
    : previous.startsWith('2')
      ? '55555555-5555-4555-8555-555555555555'
      : '66666666-6666-4666-8666-666666666666'
}

function rendererState(sessionId: string, editJournal: ReturnType<typeof createEditJournal>) {
  return {
    file: workbookFile(sessionId, 'report.xlsx'),
    editJournal,
    pendingReload: false,
    restartState: 'ready' as const,
  }
}

function workbookFile(sessionId: string, path: string): WorkbookFile {
  return {
    sessionId,
    name: 'report.xlsx',
    path,
    sha256: 'a'.repeat(64),
    entryCount: 1,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 10,
        columnCount: 10,
        columnWidths: [],
        defaultRowHeight: null,
        defaultColumnWidth: null,
        freeze: null,
        hidden: false,
        tabColor: null,
        showGridLines: true,
        tables: [],
        comments: [],
        pivotRanges: [],
        pivotTables: [],
        sparklines: [],
      },
    ],
    styles: [],
    dxfStyles: [],
    visuals: [],
    definedNames: [],
    readOnly: false,
  }
}
