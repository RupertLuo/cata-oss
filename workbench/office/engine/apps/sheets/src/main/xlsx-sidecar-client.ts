import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'

const PROTOCOL_VERSION = 1
const REQUEST_TIMEOUT_MS = 30_000
// Archive commands stream whole workbooks; large files need more headroom.
const ARCHIVE_TIMEOUT_MS = 180_000
const MAX_STDERR_LENGTH = 8_192

const SIDECAR_ERROR_MESSAGES = {
  'not-found': 'XLSX sidecar executable was not found.',
  'spawn-failed': 'XLSX sidecar could not be started.',
  'version-mismatch': 'XLSX sidecar protocol version is unsupported.',
  timeout: 'XLSX sidecar request timed out.',
  'invalid-response': 'XLSX sidecar returned an invalid response.',
  'request-failed': 'XLSX sidecar request failed.',
  exited: 'XLSX sidecar exited unexpectedly.',
} as const satisfies Record<XlsxSidecarErrorKind, string>

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timeout: NodeJS.Timeout
  readonly child: ChildProcessWithoutNullStreams
}

interface SidecarResponse {
  readonly version: number
  readonly requestId: string
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: {
    readonly code: string
    readonly message: string
  }
}

export type XlsxSidecarErrorKind =
  | 'not-found'
  | 'spawn-failed'
  | 'version-mismatch'
  | 'timeout'
  | 'invalid-response'
  | 'request-failed'
  | 'exited'

export class XlsxSidecarError extends Error {
  constructor(
    message: string,
    readonly kind: XlsxSidecarErrorKind,
    readonly details: {
      requestId?: string
      sidecarCode?: string
      exitCode?: number
      signal?: string
      stderr?: string
    } = {},
  ) {
    super(message)
    this.name = 'XlsxSidecarError'
  }
}

export class XlsxSidecarClient {
  private process: ChildProcessWithoutNullStreams | null = null
  private lines: Interface | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private stderr = ''
  private terminateCurrent: ((error: Error) => void) | null = null
  private readonly unexpectedExitListeners = new Set<(error: XlsxSidecarError) => void>()

  constructor(private readonly binaryPath: string) {}

  async open(path: string): Promise<unknown> {
    return this.request({ command: 'open', path })
  }

  async readRange(input: {
    readonly sessionId: string
    readonly sheetId: string
    readonly range: {
      readonly startRow: number
      readonly endRow: number
      readonly startColumn: number
      readonly endColumn: number
    }
  }): Promise<unknown> {
    return this.request({ command: 'read_range', ...input })
  }

  async readFormulaCells(input: {
    readonly sessionId: string
    readonly sheetId: string
  }): Promise<unknown> {
    return this.request({ command: 'read_formula_cells', ...input })
  }

  async close(sessionId: string): Promise<void> {
    await this.request({ command: 'close', sessionId })
  }

  async readMedia(input: {
    readonly sessionId: string
    readonly visualId: string
  }): Promise<unknown> {
    return this.request({ command: 'read_media', ...input })
  }

  async convertWorkbook(input: { path: string; targetPath: string }): Promise<unknown> {
    return this.request({ command: 'convert_workbook', ...input }, ARCHIVE_TIMEOUT_MS)
  }

  async archiveManifest(path: string): Promise<unknown> {
    return this.request({ command: 'archive_manifest', path }, ARCHIVE_TIMEOUT_MS)
  }

  async readEntries(input: {
    readonly path: string
    readonly entries: readonly string[]
    readonly outputDir: string
  }): Promise<unknown> {
    return this.request({ command: 'read_entries', ...input }, ARCHIVE_TIMEOUT_MS)
  }

  async scanEntries(input: {
    readonly path: string
    readonly entries: readonly string[]
    readonly needle: string
  }): Promise<unknown> {
    return this.request({ command: 'scan_entries', ...input }, ARCHIVE_TIMEOUT_MS)
  }

  async saveArchive(input: {
    readonly sourcePath: string
    readonly targetPath: string
    readonly replacements: readonly { name: string; contentPath: string }[]
    readonly removals: readonly string[]
    readonly additions: readonly { name: string; contentPath: string }[]
  }): Promise<unknown> {
    return this.request({ command: 'save_archive', ...input }, ARCHIVE_TIMEOUT_MS)
  }

  /** IronCalc-backed recalculation: load the file, apply the pending edits,
   * evaluate, and return the requested cells' computed values. Fail-soft —
   * callers keep cached values when this errors. */
  async recalcCells(input: {
    readonly path: string
    readonly edits: readonly {
      readonly sheet: string
      readonly row: number
      readonly column: number
      readonly input: string
    }[]
    readonly reads: readonly {
      readonly sheet: string
      readonly range: {
        readonly startRow: number
        readonly endRow: number
        readonly startColumn: number
        readonly endColumn: number
      }
    }[]
  }): Promise<unknown> {
    return this.request({ command: 'recalc_cells', ...input }, ARCHIVE_TIMEOUT_MS)
  }

  /** spawn the sidecar ahead of the first request to hide process cold-start */
  start(): void {
    this.ensureStarted()
  }

  getProcessId(): number | null {
    return this.process?.pid ?? null
  }

  onUnexpectedExit(listener: (error: XlsxSidecarError) => void): () => void {
    this.unexpectedExitListeners.add(listener)
    return () => this.unexpectedExitListeners.delete(listener)
  }

  stop(): void {
    const child = this.process
    if (!child) return
    this.terminateCurrent?.(new Error('XLSX sidecar stopped.'))
    child.kill()
  }

  private request(
    command: Readonly<Record<string, unknown>>,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const child = this.ensureStarted()
    const requestId = crypto.randomUUID()
    const payload = JSON.stringify({
      version: PROTOCOL_VERSION,
      requestId,
      ...command,
    })
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new XlsxSidecarError(SIDECAR_ERROR_MESSAGES.timeout, 'timeout', { requestId }))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timeout, child })
      child.stdin.write(`${payload}\n`, (error) => {
        if (!error) return
        const pending = this.pending.get(requestId)
        if (!pending) return
        clearTimeout(pending.timeout)
        this.pending.delete(requestId)
        pending.reject(error)
      })
    })
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.process && !this.process.killed) return this.process
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.binaryPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      throw spawnError(error)
    }
    this.process = child
    this.stderr = ''
    const lines = createInterface({ input: child.stdout })
    let stderr = ''
    let terminalHandled = false
    const handleTerminal = (error: Error) => {
      if (terminalHandled) return
      terminalHandled = true
      lines.close()
      this.rejectPending(error, child, true)
      if (this.process !== child) return
      this.process = null
      this.lines = null
      this.stderr = ''
      this.terminateCurrent = null
      if (error instanceof XlsxSidecarError && error.kind === 'exited') {
        for (const listener of this.unexpectedExitListeners) {
          try {
            listener(error)
          } catch {
            // One observer cannot prevent other affected sessions from recovering.
          }
        }
      }
    }
    this.lines = lines
    this.terminateCurrent = handleTerminal
    lines.on('line', (line) => this.handleLine(line, child))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_STDERR_LENGTH)
      if (this.process === child) this.stderr = stderr
    })
    child.once('error', (error) => {
      handleTerminal(spawnError(error))
    })
    child.once('exit', (code, signal) => {
      const detail = stderr.trim()
      handleTerminal(
        new XlsxSidecarError(SIDECAR_ERROR_MESSAGES.exited, 'exited', {
          ...(typeof code === 'number' ? { exitCode: code } : {}),
          ...(signal ? { signal } : {}),
          ...(detail ? { stderr: detail } : {}),
        }),
      )
    })
    return child
  }

  private handleLine(line: string, child: ChildProcessWithoutNullStreams): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      this.rejectPending(
        new XlsxSidecarError('XLSX sidecar returned invalid JSON.', 'invalid-response'),
        child,
      )
      return
    }
    if (!hasResponseEnvelope(parsed) || !hasValidErrorPayload(parsed)) {
      this.rejectPending(
        new XlsxSidecarError(SIDECAR_ERROR_MESSAGES['invalid-response'], 'invalid-response'),
        child,
      )
      return
    }
    const response = parsed
    if (response.version !== PROTOCOL_VERSION) {
      this.rejectPending(
        new XlsxSidecarError(SIDECAR_ERROR_MESSAGES['version-mismatch'], 'version-mismatch', {
          requestId: response.requestId,
        }),
        child,
      )
      return
    }
    const pending = this.pending.get(response.requestId)
    if (!pending || pending.child !== child) return
    clearTimeout(pending.timeout)
    this.pending.delete(response.requestId)
    if (response.ok) {
      pending.resolve(response.result)
      return
    }
    const responseError = response.error
    if (!responseError) {
      pending.reject(
        new XlsxSidecarError(SIDECAR_ERROR_MESSAGES['invalid-response'], 'invalid-response'),
      )
      return
    }
    pending.reject(
      new XlsxSidecarError(SIDECAR_ERROR_MESSAGES['request-failed'], 'request-failed', {
        requestId: response.requestId,
        sidecarCode: responseError.code,
      }),
    )
  }

  private rejectPending(
    error: Error,
    child?: ChildProcessWithoutNullStreams,
    attachRequestId = false,
  ): void {
    for (const [requestId, pending] of this.pending) {
      if (child && pending.child !== child) continue
      clearTimeout(pending.timeout)
      pending.reject(
        attachRequestId && error instanceof XlsxSidecarError
          ? new XlsxSidecarError(error.message, error.kind, {
              ...error.details,
              requestId,
            })
          : error,
      )
      this.pending.delete(requestId)
    }
  }
}

function hasResponseEnvelope(value: unknown): value is SidecarResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'version') === 'number' &&
    typeof Reflect.get(value, 'requestId') === 'string' &&
    typeof Reflect.get(value, 'ok') === 'boolean'
  )
}

function hasValidErrorPayload(response: SidecarResponse): boolean {
  if (response.ok) return true
  return (
    typeof response.error === 'object' &&
    response.error !== null &&
    typeof response.error.code === 'string' &&
    typeof response.error.message === 'string'
  )
}

function spawnError(error: unknown): XlsxSidecarError {
  const source = error instanceof Error ? error : new Error(String(error))
  const code = (source as NodeJS.ErrnoException).code
  const kind = code === 'ENOENT' ? 'not-found' : 'spawn-failed'
  return new XlsxSidecarError(SIDECAR_ERROR_MESSAGES[kind], kind)
}
