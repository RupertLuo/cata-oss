export interface SlidesRestartBinding<Session extends { path: string }> {
  oldWebContentsId: number
  newWebContentsId: number
  session: Session
  filePath: string
  recoveryPath?: string
  untitledRecoveryPath?: string
}

interface RestartCandidate<Session extends { path: string }> {
  session: Session
  recoveryPath?: string
  untitledRecoveryPath?: string
}

/** Owns renderer-id rebinding while Foundation replaces one editor tab. */
export class SlidesRestartStore<Session extends { path: string }> {
  private readonly candidates = new Map<number, RestartCandidate<Session>>()
  private readonly retired = new Set<number>()
  private readonly restoring = new Set<number>()

  constructor(
    private readonly sessions: Map<number, Session>,
    private readonly untitledRecovery: Map<number, string>,
    private readonly recoveryPathFor: (filePath: string) => string,
  ) {}

  retain(webContentsId: number, rendererGone: boolean): boolean {
    const session = this.sessions.get(webContentsId)
    if (!session) return false
    if (!this.candidates.has(webContentsId)) {
      this.candidates.set(webContentsId, {
        session,
        ...(session.path ? { recoveryPath: this.recoveryPathFor(session.path) } : {}),
        ...(this.untitledRecovery.get(webContentsId)
          ? { untitledRecoveryPath: this.untitledRecovery.get(webContentsId)! }
          : {}),
      })
    }
    if (rendererGone) {
      this.retired.add(webContentsId)
      this.restoring.add(webContentsId)
    }
    return true
  }

  releaseResponsive(webContentsId: number): void {
    if (!this.retired.has(webContentsId)) this.candidates.delete(webContentsId)
  }

  revive(webContentsId: number): void {
    if (!this.sessions.has(webContentsId)) return
    this.candidates.delete(webContentsId)
    this.retired.delete(webContentsId)
    // A crashed renderer keeps its hydration gate until consumePendingOpen finishes.
    // A responsive (never-gone) renderer was never inserted into `restoring`.
  }

  shouldRetainOnDestroy(webContentsId: number): boolean {
    const retained = this.candidates.has(webContentsId)
    if (retained) {
      this.retired.add(webContentsId)
    } else {
      this.retired.delete(webContentsId)
      this.restoring.delete(webContentsId)
    }
    return retained
  }

  rebind(
    oldWebContentsId: number,
    newWebContentsId: number,
  ): SlidesRestartBinding<Session> | undefined {
    const candidate = this.candidates.get(oldWebContentsId)
    if (!candidate) return undefined

    this.candidates.delete(oldWebContentsId)
    this.retired.delete(oldWebContentsId)
    this.restoring.delete(oldWebContentsId)
    this.retired.delete(newWebContentsId)
    this.restoring.add(newWebContentsId)
    this.sessions.delete(oldWebContentsId)
    this.sessions.set(newWebContentsId, candidate.session)

    const untitledRecoveryPath =
      this.untitledRecovery.get(oldWebContentsId) ?? candidate.untitledRecoveryPath
    this.untitledRecovery.delete(oldWebContentsId)
    if (untitledRecoveryPath) this.untitledRecovery.set(newWebContentsId, untitledRecoveryPath)

    return {
      oldWebContentsId,
      newWebContentsId,
      session: candidate.session,
      filePath: candidate.session.path,
      ...(candidate.recoveryPath ? { recoveryPath: candidate.recoveryPath } : {}),
      ...(untitledRecoveryPath ? { untitledRecoveryPath } : {}),
    }
  }

  isCurrentWebContents(webContentsId: number): boolean {
    return (
      this.sessions.has(webContentsId) &&
      !this.retired.has(webContentsId) &&
      !this.restoring.has(webContentsId)
    )
  }

  finishRestore(webContentsId: number): void {
    this.restoring.delete(webContentsId)
  }
}

export function recoveryIsNewer(recoveryMtimeMs: number, sourceMtimeMs: number): boolean {
  return recoveryMtimeMs > sourceMtimeMs
}
