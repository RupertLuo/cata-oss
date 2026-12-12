import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { runDocumentPageRendererCli } from './document-page-renderer-cli'

const ONE_MIB = 1024 * 1024
const MAX_PAGE_COUNT = 128
const MAX_PNG_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_PNG_BYTES = 256 * 1024 * 1024
const DEFAULT_SUPERVISOR_DEADLINE_MS = 120_000
const MAX_TIMER_MILLISECONDS = 2_147_483_647

export function documentRendererRuntimeConfig(baseDirectory: string) {
  return {
    preloadPath: join(baseDirectory, '../preload/doc.js'),
    rendererFile: join(baseDirectory, '../static/doc/index.html'),
  }
}

interface SupervisorOptions {
  deadlineMs?: number
  terminationGraceMs?: number
  closeWaitMs?: number
  createRequestRoot?: () => Promise<string>
  quarantineDependencies?: Parameters<typeof quarantineOwnedRequestRoot>[2]
  preparePublication?: (
    request: unknown,
    pages: Array<{ page: number; png: Buffer }>,
  ) => Promise<{
    response: unknown
    commit(): Promise<void>
    rollback(): Promise<void>
  }>
  terminateWorkerTree?: (
    worker: SpawnedWorkerHandle,
    close: Promise<unknown>,
    options: { terminationGraceMs: number; closeWaitMs: number },
  ) => Promise<void>
  report?: (message: string) => void
}

type SupervisorStdoutWriter = (value: string, signal: AbortSignal) => Promise<void>

class SupervisorDeadlineError extends Error {}

function createSupervisorDeadline(milliseconds: number) {
  const abort = new AbortController()
  const timer = setTimeout(() => {
    abort.abort(new SupervisorDeadlineError('document renderer request timed out'))
  }, milliseconds)
  return {
    signal: abort.signal,
    async race<T>(operation: Promise<T>): Promise<T> {
      if (abort.signal.aborted) throw abort.signal.reason
      let onAbort!: () => void
      const expired = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abort.signal.reason)
        abort.signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([operation, expired])
      } finally {
        abort.signal.removeEventListener('abort', onAbort)
      }
    },
    throwIfExpired(): void {
      if (abort.signal.aborted) throw abort.signal.reason
    },
    dispose() {
      clearTimeout(timer)
    },
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}

async function runTaskkill(pid: number, force: boolean, timeoutMs: number): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  await new Promise<void>((resolveCommand, rejectCommand) => {
    execFile(
      join(systemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
      { windowsHide: true, timeout: timeoutMs },
      (error) => (error ? rejectCommand(error) : resolveCommand()),
    )
  })
}

interface SpawnedWorkerHandle {
  pid?: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals | number): boolean
}

interface SpawnedWorkerEvents {
  once(event: 'error', listener: (error: Error) => void): unknown
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
}

interface TerminationDependencies {
  platform?: NodeJS.Platform
  taskkill?: (pid: number, force: boolean, timeoutMs: number) => Promise<void>
  isOriginalWorkerAlive?: (worker: SpawnedWorkerHandle) => boolean
  killProcessGroup?: (groupPid: number, signal: NodeJS.Signals) => boolean
  report?: (message: string) => void
}

async function closeSettledWithin(close: Promise<unknown>, milliseconds: number): Promise<boolean> {
  return Promise.race([
    close.then(
      () => true,
      () => true,
    ),
    delay(milliseconds).then(() => false),
  ])
}

function terminationFailure(errors: unknown[], closeSettled: boolean): Error {
  const messages = errors.map(String)
  if (!closeSettled) messages.push('worker close did not settle after termination')
  return new Error(`document renderer worker cleanup failed: ${messages.join('; ')}`)
}

function trackSpawnedWorkerClose(
  worker: SpawnedWorkerEvents,
  reportFailure: (error: Error) => void,
): Promise<number> {
  worker.once('error', reportFailure)
  return new Promise<number>((resolveExit, rejectExit) => {
    worker.once('close', (code, signal) =>
      signal
        ? rejectExit(new Error(`renderer worker exited on ${signal}`))
        : resolveExit(code ?? 1),
    )
  })
}

async function terminateSpawnedWorkerTree(
  worker: SpawnedWorkerHandle,
  close: Promise<unknown>,
  options: { terminationGraceMs: number; closeWaitMs: number },
  dependencies: TerminationDependencies = {},
): Promise<void> {
  const errors: unknown[] = []
  const report = dependencies.report ?? ((message: string) => process.stderr.write(`${message}\n`))
  const reportErrors = () => {
    if (errors.length > 0) {
      report(
        `document renderer worker termination command failed: ${errors.map(String).join('; ')}`,
      )
    }
  }
  const platform = dependencies.platform ?? process.platform
  if (await closeSettledWithin(close, 0)) return
  const pid = worker.pid
  if (!pid) {
    const settled = await closeSettledWithin(close, options.closeWaitMs)
    if (!settled) throw new Error('document renderer worker cleanup lacked a PID and close')
    return
  }
  if (platform === 'win32') {
    const taskkill = dependencies.taskkill ?? runTaskkill
    const isOriginalWorkerAlive =
      dependencies.isOriginalWorkerAlive ??
      ((candidate: SpawnedWorkerHandle) =>
        candidate.exitCode === null && candidate.signalCode === null && candidate.kill(0))
    if (!isOriginalWorkerAlive(worker)) {
      const settled = await closeSettledWithin(close, options.closeWaitMs)
      if (!settled) throw terminationFailure(errors, false)
      return
    }
    try {
      await taskkill(pid, false, Math.max(options.terminationGraceMs, 1_000))
    } catch (error: unknown) {
      errors.push(error)
    }
    if (await closeSettledWithin(close, options.terminationGraceMs)) {
      reportErrors()
      return
    }
    if (!isOriginalWorkerAlive(worker)) {
      const settled = await closeSettledWithin(close, options.closeWaitMs)
      if (!settled) throw terminationFailure(errors, false)
      reportErrors()
      return
    }
    try {
      await taskkill(pid, true, Math.max(options.closeWaitMs, 2_000))
    } catch (error: unknown) {
      errors.push(error)
    }
  } else {
    const killProcessGroup =
      dependencies.killProcessGroup ??
      ((groupPid: number, signal: NodeJS.Signals) => process.kill(groupPid, signal))
    try {
      killProcessGroup(-pid, 'SIGTERM')
    } catch (error: unknown) {
      errors.push(error)
    }
    if (await closeSettledWithin(close, options.terminationGraceMs)) {
      reportErrors()
      return
    }
    try {
      killProcessGroup(-pid, 'SIGKILL')
    } catch (error: unknown) {
      errors.push(error)
    }
  }
  const settled = await closeSettledWithin(close, options.closeWaitMs)
  if (!settled) throw terminationFailure(errors, false)
  reportErrors()
}

function workerSpawnIsolation(platform: NodeJS.Platform = process.platform): { detached: boolean } {
  return { detached: platform !== 'win32' }
}

export function isDocumentPageRenderMode(argv: readonly string[]): boolean {
  return argv.includes('--cata-doc-render')
}

const REQUEST_ARGUMENT_PREFIX = '--cata-doc-render-request-base64='
const WORKER_PROFILE_ARGUMENT_PREFIX = '--cata-doc-render-worker-profile-base64='
const WORKER_TOKEN_ARGUMENT_PREFIX = '--cata-doc-render-worker-token='
const WORKER_TOKEN_ENV = 'CATA_DOC_RENDER_WORKER_TOKEN'

export function documentPageRenderRequestFromArgv(argv: readonly string[]): string | undefined {
  const encodedRequests = argv
    .filter((argument) => argument.startsWith(REQUEST_ARGUMENT_PREFIX))
    .map((argument) => argument.slice(REQUEST_ARGUMENT_PREFIX.length))
  if (encodedRequests.length === 0) return undefined
  if (
    encodedRequests.length !== 1 ||
    encodedRequests[0].length === 0 ||
    encodedRequests[0].length > ONE_MIB * 2 ||
    !/^[A-Za-z0-9_-]+$/.test(encodedRequests[0])
  ) {
    throw new Error('request argument must contain exactly one valid base64url payload')
  }
  const decoded = Buffer.from(encodedRequests[0], 'base64url')
  if (decoded.toString('base64url') !== encodedRequests[0]) {
    throw new Error('request argument is not canonical base64url')
  }
  if (decoded.byteLength > ONE_MIB) throw new Error('request argument exceeds 1 MiB')
  return decoded.toString('utf8')
}

export function holdDocumentPageRendererLifecycle(app: {
  on(event: 'window-all-closed', listener: () => void): unknown
}): void {
  // Electron otherwise exits as soon as the one hidden BrowserWindow is destroyed,
  // before the pure transaction can publish/cleanup files and write its JSON result.
  app.on('window-all-closed', () => {})
}

function workerProfileFromArgv(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const profileArguments = argv.filter((argument) =>
    argument.startsWith(WORKER_PROFILE_ARGUMENT_PREFIX),
  )
  const tokenArguments = argv.filter((argument) =>
    argument.startsWith(WORKER_TOKEN_ARGUMENT_PREFIX),
  )
  if (profileArguments.length === 0 && tokenArguments.length === 0) return undefined
  if (profileArguments.length !== 1 || tokenArguments.length !== 1) {
    throw new Error('worker handoff must contain exactly one profile and token')
  }
  const token = tokenArguments[0].slice(WORKER_TOKEN_ARGUMENT_PREFIX.length)
  if (!/^[a-f0-9]{64}$/.test(token) || environment[WORKER_TOKEN_ENV] !== token) {
    throw new Error('invalid worker handoff token')
  }
  delete environment[WORKER_TOKEN_ENV]
  const payload = profileArguments[0].slice(WORKER_PROFILE_ARGUMENT_PREFIX.length)
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) throw new Error('invalid worker profile')
  const decoded = Buffer.from(payload, 'base64url')
  if (decoded.toString('base64url') !== payload) throw new Error('invalid worker profile')
  const profile = resolve(decoded.toString('utf8'))
  const requestRoot = dirname(profile)
  const relativeRoot = relative(resolve(tmpdir()), requestRoot)
  if (
    relativeRoot === '' ||
    relativeRoot.startsWith('..') ||
    isAbsolute(relativeRoot) ||
    !basename(requestRoot).startsWith('cata-doc-render-request-') ||
    basename(profile) !== 'profile'
  ) {
    throw new Error('invalid worker profile')
  }
  const parent = lstatSync(requestRoot)
  const entry = lstatSync(profile)
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    !entry.isDirectory() ||
    entry.isSymbolicLink()
  ) {
    throw new Error('invalid worker profile')
  }
  return profile
}

const CLOSED_ERROR_CODES = new Set([
  'invalid_arguments',
  'unsupported_format',
  'legacy_doc_converter_unavailable',
  'render_timeout',
  'renderer_crash',
  'malformed_capture',
  'output_collision',
])

function exactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join('|') === [...keys].sort().join('|')
}

function validateWorkerResponse(stdout: Buffer): { normalized: string; exitCode: number } {
  if (stdout.byteLength === 0 || stdout.byteLength > ONE_MIB)
    throw new Error('worker stdout size invalid')
  const text = stdout.toString('utf8').trim()
  const value: unknown = JSON.parse(text)
  if (
    !value ||
    typeof value !== 'object' ||
    (!exactKeys(value, ['protocol_version', 'images', 'count']) &&
      !exactKeys(value, ['protocol_version', 'error']))
  ) {
    throw new Error('worker response schema invalid')
  }
  const response = value as Record<string, unknown>
  if (response.protocol_version !== 1) throw new Error('worker response version invalid')
  if ('images' in response) {
    if (
      !Array.isArray(response.images) ||
      response.images.length === 0 ||
      response.images.length > MAX_PAGE_COUNT ||
      !response.images.every((path) => typeof path === 'string' && isAbsolute(path)) ||
      response.count !== response.images.length
    ) {
      throw new Error('worker success response invalid')
    }
    return { normalized: `${JSON.stringify(value)}\n`, exitCode: 0 }
  }
  const error = response.error
  if (
    !error ||
    typeof error !== 'object' ||
    !exactKeys(error, ['code', 'message']) ||
    !CLOSED_ERROR_CODES.has((error as { code?: unknown }).code as string) ||
    typeof (error as { message?: unknown }).message !== 'string'
  ) {
    throw new Error('worker failure response invalid')
  }
  return {
    normalized: `${JSON.stringify(value)}\n`,
    exitCode: (error as { code: string }).code === 'invalid_arguments' ? 2 : 1,
  }
}

async function readOwnedWorkerImages(
  imagePaths: string[],
  workerOutput: string,
  limits: { maxPngBytes: number; maxTotalPngBytes: number } = {
    maxPngBytes: MAX_PNG_BYTES,
    maxTotalPngBytes: MAX_TOTAL_PNG_BYTES,
  },
  hooks: { afterLstat?(): Promise<void> } = {},
  signal?: AbortSignal,
): Promise<Array<{ page: number; png: Buffer }>> {
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason
  }
  const pages: Array<{ page: number; png: Buffer }> = []
  let totalBytes = 0
  for (let index = 0; index < imagePaths.length; index += 1) {
    throwIfAborted()
    const imagePath = imagePaths[index]
    if (
      resolve(imagePath) !== join(workerOutput, `page-${index + 1}.png`) ||
      dirname(imagePath) !== workerOutput
    ) {
      throw new Error('worker image escaped its owned output directory')
    }
    const before = await lstat(imagePath, { bigint: true })
    throwIfAborted()
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error('worker image must be a regular non-reparse file')
    }
    await hooks.afterLstat?.()
    throwIfAborted()
    const source = await open(imagePath, 'r')
    try {
      const pinned = await source.stat({ bigint: true })
      if (!pinned.isFile()) throw new Error('worker image must remain a regular file')
      if (pinned.size <= 0n || pinned.size > BigInt(limits.maxPngBytes)) {
        throw new Error('worker image exceeded PNG byte limit')
      }
      totalBytes += Number(pinned.size)
      if (totalBytes > limits.maxTotalPngBytes) {
        throw new Error('worker images exceeded aggregate PNG byte limit')
      }
      if (
        pinned.dev !== before.dev ||
        pinned.ino !== before.ino ||
        pinned.size !== before.size ||
        pinned.mtimeNs !== before.mtimeNs ||
        pinned.ctimeNs !== before.ctimeNs
      ) {
        throw new Error('worker image identity changed before read')
      }
      const png = Buffer.allocUnsafe(Number(pinned.size))
      let offset = 0
      while (offset < png.byteLength) {
        const { bytesRead } = await source.read(png, offset, png.byteLength - offset, offset)
        throwIfAborted()
        if (bytesRead === 0) throw new Error('worker image ended before its pinned size')
        offset += bytesRead
      }
      const trailingByte = Buffer.allocUnsafe(1)
      const trailingRead = await source.read(trailingByte, 0, 1, png.byteLength)
      throwIfAborted()
      if (trailingRead.bytesRead !== 0) throw new Error('worker image grew while being read')
      const after = await source.stat({ bigint: true })
      if (
        after.dev !== pinned.dev ||
        after.ino !== pinned.ino ||
        after.size !== pinned.size ||
        after.mtimeNs !== pinned.mtimeNs ||
        after.ctimeNs !== pinned.ctimeNs
      ) {
        throw new Error('worker image changed while being read')
      }
      pages.push({ page: index + 1, png })
    } finally {
      await source.close()
    }
  }
  return pages
}

async function quarantineOwnedRequestRoot(
  requestRoot: string,
  identity: { dev: bigint; ino: bigint },
  dependencies: {
    afterRename?(quarantinePath: string): Promise<void>
    remove?(quarantinePath: string): Promise<void>
  } = {},
): Promise<void> {
  const quarantinePath = join(
    dirname(requestRoot),
    `.cata-doc-render-quarantine-${randomBytes(16).toString('hex')}`,
  )
  await rename(requestRoot, quarantinePath)
  await dependencies.afterRename?.(quarantinePath)
  const quarantined = await lstat(quarantinePath, { bigint: true })
  if (
    quarantined.dev !== identity.dev ||
    quarantined.ino !== identity.ino ||
    !quarantined.isDirectory() ||
    quarantined.isSymbolicLink()
  ) {
    throw new Error('request root identity changed before quarantine cleanup')
  }
  await (
    dependencies.remove ??
    ((path: string) => rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  )(quarantinePath)
  const remains = await lstat(quarantinePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    },
  )
  if (remains) throw new Error('request root quarantine cleanup incomplete')
}

export async function runDocumentPageRendererSupervisor(
  argv: readonly string[] = process.argv,
  executable: string = process.execPath,
  stdoutWriter: SupervisorStdoutWriter = writeStdout,
  options: SupervisorOptions = {},
): Promise<number> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_SUPERVISOR_DEADLINE_MS
  const terminationGraceMs = options.terminationGraceMs ?? 250
  const closeWaitMs = options.closeWaitMs ?? 2_000
  if (
    ![deadlineMs, terminationGraceMs, closeWaitMs].every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MILLISECONDS,
    )
  ) {
    throw new Error('supervisor timing options must be positive integers within the timer range')
  }
  const deadline = createSupervisorDeadline(deadlineMs)
  const finish = (code: number) => {
    deadline.dispose()
    return code
  }
  let requestRoot: string | undefined
  let requestRootIdentity: { dev: bigint; ino: bigint } | undefined
  let profile: string | undefined
  let workerOutput: string | undefined
  let response: { normalized: string; exitCode: number } | undefined
  let requestText: string | undefined
  let renderedPages: Array<{ page: number; png: Buffer }> | undefined
  let failure: unknown
  let workerTreeConfirmedClosed = true
  const report = options.report ?? ((message: string) => process.stderr.write(`${message}\n`))
  try {
    if (
      argv.some(
        (argument) =>
          argument.startsWith(WORKER_PROFILE_ARGUMENT_PREFIX) ||
          argument.startsWith(WORKER_TOKEN_ARGUMENT_PREFIX),
      )
    ) {
      throw new Error('public invocation contains private worker arguments')
    }
    requestText =
      documentPageRenderRequestFromArgv(argv) ??
      (await readBoundedStdin(process.stdin, deadline.signal))
    deadline.throwIfExpired()
    requestRoot = await (
      options.createRequestRoot ?? (() => mkdtemp(join(tmpdir(), 'cata-doc-render-request-')))
    )()
    const createdRoot = await lstat(requestRoot, { bigint: true })
    if (!createdRoot.isDirectory() || createdRoot.isSymbolicLink()) {
      throw new Error('request root is not owned')
    }
    requestRootIdentity = { dev: createdRoot.dev, ino: createdRoot.ino }
    deadline.throwIfExpired()
    profile = join(requestRoot, 'profile')
    await mkdir(profile)
    deadline.throwIfExpired()
    let workerRequestText = requestText
    let requestValue: unknown
    try {
      requestValue = JSON.parse(requestText)
    } catch {
      // The worker owns closed-schema diagnostics for malformed request JSON.
    }
    if (requestValue && typeof requestValue === 'object' && !Array.isArray(requestValue)) {
      workerOutput = join(requestRoot, 'pages')
      await mkdir(workerOutput)
      deadline.throwIfExpired()
      workerRequestText = JSON.stringify({ ...requestValue, output_dir: workerOutput })
    }
    const entry = argv[1]
    if (!entry || !isAbsolute(entry)) throw new Error('renderer entry path is unavailable')
    deadline.throwIfExpired()
    const encodedProfile = Buffer.from(profile, 'utf8').toString('base64url')
    const token = randomBytes(32).toString('hex')
    const workerArguments = [
      entry,
      ...argv.slice(2).filter((argument) => !argument.startsWith(REQUEST_ARGUMENT_PREFIX)),
      `${REQUEST_ARGUMENT_PREFIX}${Buffer.from(workerRequestText, 'utf8').toString('base64url')}`,
      `${WORKER_PROFILE_ARGUMENT_PREFIX}${encodedProfile}`,
      `${WORKER_TOKEN_ARGUMENT_PREFIX}${token}`,
    ]
    const env = Object.fromEntries(
      [
        'PATH',
        'SystemRoot',
        'WINDIR',
        'TEMP',
        'TMP',
        'APPDATA',
        'LOCALAPPDATA',
        'USERPROFILE',
        'LANG',
        'LC_ALL',
        'NODE_ENV',
      ]
        .map((name) => [name, process.env[name]])
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )
    env[WORKER_TOKEN_ENV] = token
    const worker = spawn(executable, workerArguments, {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
      ...workerSpawnIsolation(),
    })
    workerTreeConfirmedClosed = false
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    let overflow = false
    let rejectProtocol!: (error: Error) => void
    const protocolFailure = new Promise<never>((_resolve, reject) => {
      rejectProtocol = reject
    })
    worker.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > ONE_MIB) {
        overflow = true
        rejectProtocol(new Error('worker stdout exceeded 1 MiB'))
      } else {
        stdout.push(chunk)
      }
    })
    const workerClose = trackSpawnedWorkerClose(worker, rejectProtocol).finally(() => {
      workerTreeConfirmedClosed = true
    })
    let workerExit: number
    try {
      workerExit = await deadline.race(Promise.race([workerClose, protocolFailure]))
    } catch (error: unknown) {
      await (options.terminateWorkerTree ?? terminateSpawnedWorkerTree)(worker, workerClose, {
        terminationGraceMs,
        closeWaitMs,
      })
      throw error
    }
    if (overflow) throw new Error('worker stdout exceeded 1 MiB')
    response = validateWorkerResponse(Buffer.concat(stdout))
    if (workerExit !== response.exitCode) throw new Error('worker exit status mismatched response')
    if (response.exitCode === 0) {
      if (!workerOutput) throw new Error('worker success lacked an owned output directory')
      const value = JSON.parse(response.normalized) as { images: string[] }
      renderedPages = await readOwnedWorkerImages(
        value.images,
        workerOutput,
        undefined,
        undefined,
        deadline.signal,
      )
      deadline.throwIfExpired()
    }
  } catch (error: unknown) {
    failure = error
  } finally {
    if (requestRoot && requestRootIdentity) {
      if (!workerTreeConfirmedClosed) {
        report(
          `document renderer retained request root after unconfirmed worker close: path=${JSON.stringify(requestRoot)} dev=${requestRootIdentity.dev} ino=${requestRootIdentity.ino}`,
        )
      } else {
        try {
          await quarantineOwnedRequestRoot(
            requestRoot,
            requestRootIdentity,
            options.quarantineDependencies,
          )
          deadline.throwIfExpired()
        } catch (error: unknown) {
          if (error instanceof SupervisorDeadlineError) failure = error
          else failure ??= error
        }
      }
    }
  }
  if (failure || !response) {
    process.stderr.write(`document page renderer supervisor failed: ${String(failure)}\n`)
    const envelope =
      failure instanceof SupervisorDeadlineError
        ? `${JSON.stringify({
            protocol_version: 1,
            error: {
              code: 'render_timeout',
              message: 'document renderer request timed out',
            },
          })}\n`
        : crashEnvelope()
    await stdoutWriter(envelope, deadline.signal).catch(() => {})
    return finish(1)
  }
  let finalPublication: { commit(): Promise<void>; rollback(): Promise<void> } | undefined
  if (response.exitCode === 0) {
    if (!requestText || !renderedPages) {
      await stdoutWriter(crashEnvelope(), deadline.signal).catch(() => {})
      return finish(1)
    }
    try {
      deadline.throwIfExpired()
      const preparePublication =
        options.preparePublication ??
        (async (request: unknown, pages: Array<{ page: number; png: Buffer }>) => {
          const { prepareRenderedDocumentPagePublication } =
            await import('./document-page-renderer')
          return prepareRenderedDocumentPagePublication(request, pages)
        })
      const publication = await preparePublication(JSON.parse(requestText), renderedPages)
      finalPublication = publication
      deadline.throwIfExpired()
      response = validateWorkerResponse(Buffer.from(`${JSON.stringify(publication.response)}\n`))
    } catch (error: unknown) {
      process.stderr.write(
        `document page renderer supervisor could not prepare publication: ${String(error)}\n`,
      )
      await finalPublication?.rollback().catch(() => {})
      const envelope =
        error instanceof SupervisorDeadlineError
          ? `${JSON.stringify({
              protocol_version: 1,
              error: {
                code: 'render_timeout',
                message: 'document renderer request timed out',
              },
            })}\n`
          : crashEnvelope()
      await stdoutWriter(envelope, deadline.signal).catch(() => {})
      return finish(1)
    }
  }
  try {
    deadline.throwIfExpired()
    // A resolved success write is the external commit point. Never abandon the
    // write or roll publication back after the complete response became visible.
    await stdoutWriter(response.normalized, deadline.signal)
  } catch (error: unknown) {
    await finalPublication?.rollback().catch(() => {})
    process.stderr.write(
      `document page renderer supervisor could not flush stdout: ${String(error)}\n`,
    )
    return finish(1)
  }
  try {
    await finalPublication?.commit()
  } catch (error: unknown) {
    process.stderr.write(
      `document page renderer post-write publication cleanup failed: ${String(error)}\n`,
    )
  }
  return finish(response.exitCode)
}

async function readBoundedStdin(
  input: Readable = process.stdin,
  signal?: AbortSignal,
): Promise<string> {
  input.setEncoding('utf8')
  if (input.readableEnded) return ''
  return new Promise<string>((resolveInput, rejectInput) => {
    let value = ''
    const cleanup = () => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      input.removeListener('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const settleError = (error: unknown) => {
      cleanup()
      input.pause()
      rejectInput(error)
    }
    const onData = (chunk: string | Buffer) => {
      value += String(chunk)
      if (Buffer.byteLength(value, 'utf8') > ONE_MIB) {
        settleError(new Error('stdin request exceeds 1 MiB'))
      }
    }
    const onEnd = () => {
      cleanup()
      resolveInput(value)
    }
    const onError = (error: Error) => settleError(error)
    const onAbort = () => settleError(signal?.reason)
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    else input.resume()
  })
}

function redirectConsoleDiagnostics(): void {
  const diagnostic = (...values: unknown[]) => {
    process.stderr.write(`${values.map(String).join(' ')}\n`)
  }
  console.log = diagnostic
  console.info = diagnostic
  console.warn = diagnostic
  console.error = diagnostic
}

async function writeStdout(value: string, _signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    process.stdout.write(value, (error) => (error ? rejectWrite(error) : resolveWrite()))
  })
}

export async function finishDocumentPageRendererProcess(
  stdout: string,
  exitCode: number,
  app: { exit(code: number): void },
  stdoutWriter: (value: string) => Promise<void> = writeStdout,
  report: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
): Promise<void> {
  let effectiveExitCode = exitCode
  try {
    await stdoutWriter(stdout)
  } catch (error: unknown) {
    if (effectiveExitCode === 0) effectiveExitCode = 1
    report(`document page renderer could not flush stdout: ${String(error)}`)
  } finally {
    app.exit(effectiveExitCode)
  }
}

interface DocumentPageRendererApp {
  commandLine: { appendSwitch(name: string, value?: string): void }
  on(event: 'window-all-closed', listener: () => void): unknown
  setPath(name: 'userData', path: string): void
  exit(code: number): void
}

const crashEnvelope = () =>
  `${JSON.stringify({
    protocol_version: 1,
    error: { code: 'renderer_crash', message: 'document renderer process failed' },
  })}\n`

export async function runDocumentPageRendererBootstrap(
  app: DocumentPageRendererApp,
  profile: string,
  execute: () => Promise<{ stdout: string; exitCode: number }>,
  stdoutWriter: (value: string) => Promise<void> = writeStdout,
  report: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
): Promise<void> {
  let stdout = crashEnvelope()
  let exitCode = 1
  try {
    app.commandLine.appendSwitch('force-device-scale-factor', '1')
    holdDocumentPageRendererLifecycle(app)
    app.setPath('userData', profile)
    ;({ stdout, exitCode } = await execute())
  } catch (error: unknown) {
    report(`document page renderer process failed: ${String(error)}`)
  } finally {
    await finishDocumentPageRendererProcess(stdout, exitCode, app, stdoutWriter, report)
  }
}

export function startDocumentPageRendererProcess(): void {
  let workerProfile: string | undefined
  try {
    workerProfile = workerProfileFromArgv(process.argv)
  } catch (error: unknown) {
    process.stderr.write(`document page renderer rejected its worker profile: ${String(error)}\n`)
    void writeStdout(crashEnvelope()).finally(() => {
      process.exitCode = 1
    })
    return
  }
  if (!workerProfile) {
    if (process.env.ELECTRON_RUN_AS_NODE !== '1') {
      process.stderr.write('document page renderer supervisor requires ELECTRON_RUN_AS_NODE=1\n')
      void writeStdout(crashEnvelope()).finally(() => {
        process.exitCode = 1
      })
      return
    }
    void runDocumentPageRendererSupervisor().then((code) => {
      process.exitCode = code
    })
    return
  }
  redirectConsoleDiagnostics()
  void import('electron')
    .then(({ app }) =>
      runDocumentPageRendererBootstrap(app, workerProfile, async () => {
        let stdout = ''
        const [
          { installNavigationGuard },
          { configureDocsRuntime, registerDocsIpc },
          { executeDocumentPageRender },
          { createElectronDocumentPageCompositor },
        ] = await Promise.all([
          import('@genoffice/electron-utils'),
          import('./docs-main'),
          import('./document-page-renderer'),
          import('./document-page-renderer-electron'),
        ])
        configureDocsRuntime(documentRendererRuntimeConfig(__dirname))
        installNavigationGuard(app)
        registerDocsIpc()
        const compositor = createElectronDocumentPageCompositor()
        const exitCode = await runDocumentPageRendererCli(
          {
            readStdin: async () =>
              documentPageRenderRequestFromArgv(process.argv) ?? (await readBoundedStdin()),
            writeStdout: (value) => {
              stdout += value
            },
            writeStderr: (value) => process.stderr.write(value),
          },
          (request) => executeDocumentPageRender(request, compositor),
        )
        return { stdout, exitCode }
      }),
    )
    .catch(async (error: unknown) => {
      process.stderr.write(`document page renderer could not load Electron: ${String(error)}\n`)
      await writeStdout(crashEnvelope()).catch(() => {
        process.exitCode = 1
      })
      process.exitCode = 1
    })
}

export const documentPageRendererEntryInternals = {
  quarantineOwnedRequestRoot,
  readBoundedStdin,
  readOwnedWorkerImages,
  trackSpawnedWorkerClose,
  terminateSpawnedWorkerTree,
  validateWorkerResponse,
  workerSpawnIsolation,
  workerProfileFromArgv,
}
