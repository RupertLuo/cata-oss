export interface SlidesRestartOpenOptions<Result> {
  openPreferred(): Promise<Result | null>
  openRetained(): Result | null
  onPreferredError?(error: unknown): void
}

export type SlidesRestartOpenResolution<Result> =
  { source: 'preferred'; result: Result } | { source: 'retained'; result: Result }

export function restoreRetainedSlidesSession<Session, Result>(
  sessions: Map<number, Session>,
  webContentsId: number,
  retainedSession: Session,
  openRetained: (session: Session) => Result,
): Result {
  sessions.set(webContentsId, retainedSession)
  return openRetained(retainedSession)
}

/** Prefer disk/recovery hydration, but never discard the rebound in-memory session on failure. */
export async function resolveSlidesRestartOpen<Result>(
  options: SlidesRestartOpenOptions<Result>,
): Promise<SlidesRestartOpenResolution<Result> | null> {
  try {
    const preferred = await options.openPreferred()
    if (preferred !== null) return { source: 'preferred', result: preferred }
  } catch (error) {
    try {
      options.onPreferredError?.(error)
    } catch {
      // Diagnostic publication must never suppress the authoritative retained fallback.
    }
  }

  const retained = options.openRetained()
  return retained === null ? null : { source: 'retained', result: retained }
}
