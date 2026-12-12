import type { WorkbookFile } from '../shared/desktop-api'

export interface RecoverableSessionGroup<TKey, TClient = object, TSession = { path: string }> {
  readonly key: TKey
  readonly client: TClient
  readonly sessions: ReadonlyMap<string, TSession>
  readonly currentSessionId?: string
  readonly transientSessionIds?: ReadonlySet<string>
}

export interface RecoveredSessionEvent {
  readonly previousSessionId: string
  readonly file: WorkbookFile
}

interface RecoveredSessionGroup<TKey, TClient, TSession> {
  readonly key: TKey
  readonly client: TClient
  readonly sessions: Map<string, TSession>
  readonly events: readonly RecoveredSessionEvent[]
}

interface FailedSessionGroup<TKey, TClient, TSession> {
  readonly key: TKey
  readonly client: TClient
  readonly sessions: Map<string, TSession>
  readonly diagnostic: { readonly code: 'SIDECAR_RECOVERY_FAILED'; readonly message: string }
}

export async function recoverSidecarSessionGroups<TKey, TClient, TSession>(input: {
  readonly failedClient: TClient & { stop(): void }
  readonly groups: readonly RecoverableSessionGroup<TKey, TClient, TSession>[]
  readonly createClient: () => TClient
  readonly reopen: (
    client: TClient,
    previousSessionId: string,
    session: TSession,
  ) => Promise<{ readonly file: WorkbookFile; readonly session: TSession }>
  readonly closeFreshSession?: (client: TClient, sessionId: string) => Promise<void>
  readonly stopFailedClient?: boolean
  readonly forbiddenSessionIds?: ReadonlySet<string>
  readonly isGroupAlive?: (key: TKey) => boolean
}): Promise<{
  readonly recovered: readonly RecoveredSessionGroup<TKey, TClient, TSession>[]
  readonly failed: readonly FailedSessionGroup<TKey, TClient, TSession>[]
  readonly unaffected: readonly RecoverableSessionGroup<TKey, TClient, TSession>[]
  readonly freshClient?: TClient
}> {
  const affected = input.groups.filter((group) => group.client === input.failedClient)
  const unaffected = input.groups.filter((group) => group.client !== input.failedClient)
  if (input.stopFailedClient !== false) {
    try {
      input.failedClient.stop()
    } catch {
      // The failed process is already terminal; recovery still uses a fresh client.
    }
  }

  let freshClient: TClient
  try {
    freshClient = input.createClient()
  } catch {
    return {
      recovered: [],
      failed: affected.map((group) => failedGroup(group.key, input.failedClient)),
      unaffected,
    }
  }

  const recovered: RecoveredSessionGroup<TKey, TClient, TSession>[] = []
  const failed: FailedSessionGroup<TKey, TClient, TSession>[] = []
  const previousSessionIds = new Set([
    ...affected.flatMap((group) => [...group.sessions.keys()]),
    ...(input.forbiddenSessionIds ?? []),
  ])
  const freshSessionIds = new Set<string>()
  for (const group of affected) {
    const sessions = new Map<string, TSession>()
    const events: RecoveredSessionEvent[] = []
    const openedIds: string[] = []
    try {
      if (input.isGroupAlive && !input.isGroupAlive(group.key)) {
        throw new Error('The workbook tab was destroyed before recovery.')
      }
      for (const [previousSessionId, session] of group.sessions) {
        if (group.transientSessionIds?.has(previousSessionId)) continue
        const opened = await input.reopen(freshClient, previousSessionId, session)
        if (
          previousSessionIds.has(opened.file.sessionId) ||
          freshSessionIds.has(opened.file.sessionId)
        ) {
          throw new Error('Recovered sidecar returned a stale or duplicate session id.')
        }
        openedIds.push(opened.file.sessionId)
        freshSessionIds.add(opened.file.sessionId)
        if (input.isGroupAlive && !input.isGroupAlive(group.key)) {
          throw new Error('The workbook tab was destroyed during recovery.')
        }
        sessions.set(opened.file.sessionId, opened.session)
        if (previousSessionId === group.currentSessionId) {
          events.push({ previousSessionId, file: opened.file })
        }
      }
      recovered.push({ key: group.key, client: freshClient, sessions, events })
    } catch {
      await Promise.all(
        openedIds.map(async (sessionId) => {
          try {
            await input.closeFreshSession?.(freshClient, sessionId)
          } catch {
            // Cleanup is best effort; one failure must not block other sessions or groups.
          }
        }),
      )
      for (const sessionId of openedIds) freshSessionIds.delete(sessionId)
      failed.push(failedGroup(group.key, freshClient))
    }
  }
  return { recovered, failed, unaffected, freshClient }
}

export function selectRecoverableSessionGroups<
  TKey,
  TClient,
  TSession,
  TEntry extends {
    readonly key: TKey
    readonly client: TClient
    readonly restartState: 'ready' | 'restarting' | 'failed'
    readonly sessions: ReadonlyMap<string, TSession>
  },
>(entries: readonly TEntry[], failedClient: TClient): TEntry[] {
  return entries.filter((entry) => entry.client === failedClient && entry.restartState !== 'failed')
}

function failedGroup<TKey, TClient, TSession>(
  key: TKey,
  client: TClient,
): FailedSessionGroup<TKey, TClient, TSession> {
  return {
    key,
    client,
    sessions: new Map(),
    diagnostic: {
      code: 'SIDECAR_RECOVERY_FAILED',
      message: 'The spreadsheet session could not be recovered.',
    },
  }
}
