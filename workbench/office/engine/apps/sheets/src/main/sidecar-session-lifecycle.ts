export type SessionLifecycleKind = 'live' | 'transient'

export type SessionResolution<TSession> =
  | { readonly status: 'live'; readonly session: TSession }
  | { readonly status: 'transient' }
  | { readonly status: 'stale' }

export interface SessionLifecycleOperation {
  readonly generation: number
  release(): void
}

export function rendererRestartPreviousId(
  pendingRendererSessionId: string | undefined,
  recoveredPreviousSessionId: string,
): string {
  return pendingRendererSessionId ?? recoveredPreviousSessionId
}

export function rendererHydrationRetrySnapshot<TSession>(input: {
  readonly sessions: ReadonlyMap<string, TSession>
  readonly currentSessionId: string
  readonly rendererSessionId: string
}): { readonly sessions: Map<string, TSession>; readonly currentSessionId: string } {
  const sessions = new Map(input.sessions)
  const current = sessions.get(input.currentSessionId)
  if (current === undefined) throw new Error('The pre-recovery current session is unavailable.')
  sessions.delete(input.currentSessionId)
  sessions.set(input.rendererSessionId, current)
  return { sessions, currentSessionId: input.rendererSessionId }
}

export class SessionGenerationLedger {
  readonly #retired = new Set<string>()

  remember(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) this.#retired.add(sessionId)
  }

  has(sessionId: string): boolean {
    return this.#retired.has(sessionId)
  }

  snapshot(): Set<string> {
    return new Set(this.#retired)
  }
}

export function commitSaveSessions<TSession>(input: {
  readonly registry: SessionLifecycleRegistry<TSession>
  readonly transactionSessions: ReadonlyMap<string, TSession>
  readonly requestedSessionId: string
  readonly result:
    | { readonly status: 'success'; readonly file: { readonly sessionId: string } }
    | { readonly status: 'failed'; readonly error: { readonly targetChanged?: boolean } }
    | { readonly status: 'canceled' }
}): boolean {
  const currentSessionId =
    input.result.status === 'success'
      ? input.result.file.sessionId
      : input.result.status === 'failed' && input.result.error.targetChanged === true
        ? input.requestedSessionId
        : undefined
  if (currentSessionId === undefined) return false
  input.registry.commitSessions({
    sessions: input.transactionSessions,
    currentSessionId,
  })
  return true
}

export class SessionLifecycleRegistry<TSession> {
  readonly sessions = new Map<string, TSession>()
  readonly retiredSessionIds = new Set<string>()
  readonly #kinds = new Map<string, SessionLifecycleKind>()
  #currentSessionId: string | undefined
  #generation = 0
  #acceptingOperations = true
  #activeOperations = 0
  #idleWaiters: Array<() => void> = []

  get currentSessionId(): string | undefined {
    return this.#currentSessionId
  }

  registerLive(sessionId: string, session: TSession): void {
    this.#register(sessionId, session, 'live')
  }

  registerTransient(sessionId: string, session: TSession): void {
    this.#register(sessionId, session, 'transient')
  }

  promoteTransient(sessionId: string): void {
    if (this.#kinds.get(sessionId) !== 'transient' || !this.sessions.has(sessionId)) {
      throw new Error('Only an active transient sidecar session can be promoted.')
    }
    this.#kinds.set(sessionId, 'live')
  }

  beginOperation(): SessionLifecycleOperation {
    if (!this.#acceptingOperations) {
      throw new Error('The sidecar session generation is restarting.')
    }
    const generation = this.#generation
    let released = false
    this.#activeOperations += 1
    return {
      generation,
      release: () => {
        if (released) return
        released = true
        this.#activeOperations -= 1
        if (this.#activeOperations !== 0) return
        const waiters = this.#idleWaiters
        this.#idleWaiters = []
        for (const resolve of waiters) resolve()
      },
    }
  }

  isOperationCurrent(operation: Pick<SessionLifecycleOperation, 'generation'>): boolean {
    return operation.generation === this.#generation
  }

  quiesce(): Promise<void> {
    this.#acceptingOperations = false
    if (this.#activeOperations === 0) return Promise.resolve()
    return new Promise((resolve) => this.#idleWaiters.push(resolve))
  }

  advanceGeneration(): void {
    this.#generation += 1
    this.#acceptingOperations = true
  }

  invalidateGeneration(): void {
    this.#generation += 1
    this.#acceptingOperations = false
  }

  setCurrent(sessionId: string): void {
    if (this.#kinds.get(sessionId) !== 'live') {
      throw new Error('Only a live sidecar session can become current.')
    }
    this.#currentSessionId = sessionId
  }

  currentRestartSession(): string | undefined {
    return this.#currentSessionId !== undefined &&
      this.#kinds.get(this.#currentSessionId) === 'live'
      ? this.#currentSessionId
      : undefined
  }

  resolve(sessionId: string): SessionResolution<TSession> {
    const kind = this.#kinds.get(sessionId)
    if (kind === 'transient') return { status: 'transient' }
    const session = this.sessions.get(sessionId)
    return kind === 'live' && session !== undefined
      ? { status: 'live', session }
      : { status: 'stale' }
  }

  takeForClose(
    sessionId: string,
  ): { readonly status: 'close'; readonly session: TSession } | { readonly status: 'stale' } {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return { status: 'stale' }
    this.sessions.delete(sessionId)
    this.#kinds.delete(sessionId)
    this.retiredSessionIds.add(sessionId)
    if (this.#currentSessionId === sessionId) this.#currentSessionId = undefined
    return { status: 'close', session }
  }

  recoverySnapshot(): {
    readonly sessions: Map<string, TSession>
    readonly transientSessionIds: Set<string>
    readonly currentSessionId?: string
  } {
    const transientSessionIds = new Set<string>()
    for (const [sessionId, kind] of this.#kinds) {
      if (kind === 'transient') transientSessionIds.add(sessionId)
    }
    return {
      sessions: new Map(this.sessions),
      transientSessionIds,
      ...(this.#currentSessionId === undefined ? {} : { currentSessionId: this.#currentSessionId }),
    }
  }

  replaceGeneration(input: {
    readonly sessions: ReadonlyMap<string, TSession>
    readonly currentSessionId?: string
  }): void {
    const previousIds = new Set(this.sessions.keys())
    for (const sessionId of input.sessions.keys()) {
      if (previousIds.has(sessionId) || this.retiredSessionIds.has(sessionId)) {
        throw new Error('A fresh sidecar generation reused a retired session id.')
      }
    }
    if (input.currentSessionId !== undefined && !input.sessions.has(input.currentSessionId)) {
      throw new Error('The current session must exist in the replacement generation.')
    }
    for (const sessionId of previousIds) this.retiredSessionIds.add(sessionId)
    this.sessions.clear()
    this.#kinds.clear()
    for (const [sessionId, session] of input.sessions) {
      this.sessions.set(sessionId, session)
      this.#kinds.set(sessionId, 'live')
    }
    this.#currentSessionId = input.currentSessionId
  }

  commitSessions(input: {
    readonly sessions: ReadonlyMap<string, TSession>
    readonly currentSessionId?: string
  }): void {
    for (const sessionId of input.sessions.keys()) {
      if (!this.sessions.has(sessionId) && this.retiredSessionIds.has(sessionId)) {
        throw new Error('A sidecar transaction reused a retired session id.')
      }
    }
    if (input.currentSessionId !== undefined && !input.sessions.has(input.currentSessionId)) {
      throw new Error('The current session must exist in the committed session set.')
    }
    for (const sessionId of this.sessions.keys()) {
      if (!input.sessions.has(sessionId)) this.retiredSessionIds.add(sessionId)
    }
    this.sessions.clear()
    this.#kinds.clear()
    for (const [sessionId, session] of input.sessions) {
      this.sessions.set(sessionId, session)
      this.#kinds.set(sessionId, 'live')
    }
    this.#currentSessionId = input.currentSessionId
  }

  failHydration(
    previousSessionId: string,
    freshSessionId: string,
  ): { readonly sessions: Map<string, TSession>; readonly currentSessionId: string } {
    if (this.#currentSessionId !== freshSessionId) {
      throw new Error('Only the current fresh session can fail renderer hydration.')
    }
    const current = this.sessions.get(freshSessionId)
    if (current === undefined || this.#kinds.get(freshSessionId) !== 'live') {
      throw new Error('The fresh renderer session is no longer live.')
    }
    const sessions = new Map(this.sessions)
    sessions.delete(freshSessionId)
    sessions.set(previousSessionId, current)
    this.replaceGeneration({ sessions: new Map() })
    return { sessions, currentSessionId: previousSessionId }
  }

  #register(sessionId: string, session: TSession, kind: SessionLifecycleKind): void {
    if (this.sessions.has(sessionId) || this.retiredSessionIds.has(sessionId)) {
      throw new Error('Sidecar session id is already active or retired.')
    }
    this.sessions.set(sessionId, session)
    this.#kinds.set(sessionId, kind)
  }
}

interface FrameLike {
  readonly mainFrame: object
  isDestroyed(): boolean
}

export function isExactMainFrame(
  expectedWebContents: object,
  sender: FrameLike,
  senderFrame: object | null | undefined,
): boolean {
  return (
    expectedWebContents === sender &&
    !sender.isDestroyed() &&
    senderFrame !== null &&
    senderFrame !== undefined &&
    senderFrame === sender.mainFrame
  )
}
