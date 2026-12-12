import { randomUUID } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { FileHandle } from 'node:fs/promises'

export const DOCUMENT_PAGE_RENDER_PROTOCOL_VERSION = 1 as const
export const MAX_COMPRESSED_DOCX_BYTES = 64 * 1024 * 1024
const MAX_TIMER_MILLISECONDS = 2_147_483_647

export const DOCUMENT_PAGE_RENDER_ERROR_CODES = [
  'invalid_arguments',
  'unsupported_format',
  'legacy_doc_converter_unavailable',
  'render_timeout',
  'renderer_crash',
  'malformed_capture',
  'output_collision',
] as const

export type DocumentPageRenderErrorCode = (typeof DOCUMENT_PAGE_RENDER_ERROR_CODES)[number]

export interface DocumentPageRenderRequest {
  protocol_version: 1
  file_path: string
  output_dir?: string
}

export interface RenderedDocumentPage {
  page: number
  png: Buffer
}

export interface DocumentPageCompositor {
  render(filePath: string, signal: AbortSignal): Promise<RenderedDocumentPage[]>
}

export interface DocumentPageRenderSuccess {
  protocol_version: 1
  images: string[]
  count: number
}

export interface DocumentPageRenderFailure {
  protocol_version: 1
  error: {
    code: DocumentPageRenderErrorCode
    message: string
  }
}

export type DocumentPageRenderResponse = DocumentPageRenderSuccess | DocumentPageRenderFailure

interface ExecuteOptions {
  timeoutMs?: number
  createInputSnapshot?: (
    filePath: string,
    signal: AbortSignal,
  ) => Promise<{ filePath: string; cleanup(): Promise<void> }>
  createOutputTransaction?: (request: DocumentPageRenderRequest) => Promise<OutputTransaction>
  publishPages?: (
    transaction: OutputTransaction,
    pages: RenderedDocumentPage[],
  ) => Promise<string[]>
}

interface InputSnapshotOptions {
  signal?: AbortSignal
  maxInputBytes?: number
  readChunk?: (
    source: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>
}

interface OwnedInputSnapshot {
  directory: string
  directoryIdentity: PathIdentity
  file: string
  fileIdentity?: PathIdentity
}

interface InputSnapshotCleanupDependencies {
  createQuarantinePath?: () => string
  afterRename?: (quarantinePath: string) => Promise<void>
}

interface OutputTransaction {
  outputDir: string
  outputIdentity: PathIdentity
  createdOutputDir: boolean
  createdDirectories: Array<{ path: string; identity: PathIdentity }>
  lockDir: string
  lockIdentity: PathIdentity
  stageDir: string
  stageIdentity: PathIdentity
  staged: string[]
  published: Array<{ path: string; staged: string }>
}

interface PathIdentity {
  dev: bigint
  ino: bigint
}

class RenderFailure extends Error {
  constructor(
    readonly code: DocumentPageRenderErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

function failure(code: DocumentPageRenderErrorCode, message: string): DocumentPageRenderFailure {
  return { protocol_version: 1, error: { code, message } }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function decodeRequest(value: unknown): DocumentPageRenderRequest {
  if (!isPlainRecord(value))
    throw new RenderFailure('invalid_arguments', 'request must be an object')
  const keys = Object.keys(value)
  if (keys.some((key) => !['protocol_version', 'file_path', 'output_dir'].includes(key))) {
    throw new RenderFailure('invalid_arguments', 'request contains an unknown property')
  }
  if (value.protocol_version !== DOCUMENT_PAGE_RENDER_PROTOCOL_VERSION) {
    throw new RenderFailure('invalid_arguments', 'protocol_version must be 1')
  }
  if (typeof value.file_path !== 'string' || !isAbsolute(value.file_path)) {
    throw new RenderFailure('invalid_arguments', 'file_path must be an absolute path')
  }
  if (
    value.output_dir !== undefined &&
    (typeof value.output_dir !== 'string' || !isAbsolute(value.output_dir))
  ) {
    throw new RenderFailure('invalid_arguments', 'output_dir must be an absolute path when present')
  }
  return {
    protocol_version: 1,
    file_path: resolve(value.file_path),
    ...(typeof value.output_dir === 'string' ? { output_dir: resolve(value.output_dir) } : {}),
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function pathIdentity(path: string): Promise<PathIdentity> {
  const entry = await lstat(path, { bigint: true })
  return { dev: entry.dev, ino: entry.ino }
}

async function assertPathIdentity(path: string, expected: PathIdentity): Promise<void> {
  await assertNoReparseTraversal(path)
  const current = await pathIdentity(path)
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new RenderFailure('output_collision', 'output path identity changed during rendering')
  }
}

async function assertNoReparseTraversal(path: string): Promise<void> {
  const absolute = resolve(path)
  const root = parse(absolute).root
  const parts = relative(root, absolute).split(sep).filter(Boolean)
  let cursor = root
  for (const part of parts) {
    cursor = join(cursor, part)
    const entry = await lstatOrNull(cursor)
    if (!entry) return
    if (entry.isSymbolicLink()) {
      throw new RenderFailure(
        'invalid_arguments',
        'paths through symlinks or reparse points are not allowed',
      )
    }
  }
}

async function validateInputPath(request: DocumentPageRenderRequest): Promise<'docx' | 'doc'> {
  await assertNoReparseTraversal(request.file_path)
  const entry = await lstatOrNull(request.file_path)
  if (!entry || !entry.isFile()) {
    throw new RenderFailure('invalid_arguments', 'file_path must name an existing regular file')
  }
  const extension = extname(request.file_path).toLowerCase()
  if (extension !== '.docx' && extension !== '.doc') {
    throw new RenderFailure('unsupported_format', 'only .docx and .doc inputs are supported')
  }
  return extension.slice(1) as 'docx' | 'doc'
}

async function cleanupPinnedInputSnapshot(
  owned: OwnedInputSnapshot,
  dependencies: InputSnapshotCleanupDependencies = {},
): Promise<void> {
  if (resolve(owned.file) !== resolve(owned.directory, 'input.docx')) return
  const quarantinePath =
    dependencies.createQuarantinePath?.() ??
    join(dirname(owned.directory), `.cata-doc-render-input-quarantine-${randomUUID()}`)
  try {
    // Moving the single request-owned directory to an undisclosed sibling path
    // isolates cleanup from replacements installed at the public pathname.
    await rename(owned.directory, quarantinePath)
    await dependencies.afterRename?.(quarantinePath)
    const directory = await lstat(quarantinePath, { bigint: true })
    if (
      directory.dev !== owned.directoryIdentity.dev ||
      directory.ino !== owned.directoryIdentity.ino ||
      !directory.isDirectory() ||
      directory.isSymbolicLink()
    ) {
      return
    }

    const isolatedFile = join(quarantinePath, 'input.docx')
    const input = await lstat(isolatedFile, { bigint: true }).catch(() => null)
    if (
      input &&
      owned.fileIdentity &&
      input.dev === owned.fileIdentity.dev &&
      input.ino === owned.fileIdentity.ino &&
      input.isFile() &&
      !input.isSymbolicLink()
    ) {
      await unlink(isolatedFile)
    }
    await removeOwnedDirectoryIfEmpty(quarantinePath, owned.directoryIdentity)
  } catch {
    // Cleanup is best effort. Never recurse through a pathname that could have
    // been replaced by another actor.
  }
}

async function createPinnedInputSnapshot(filePath: string): Promise<{
  filePath: string
  cleanup(): Promise<void>
}>
async function createPinnedInputSnapshot(
  filePath: string,
  options?: InputSnapshotOptions,
): Promise<{ filePath: string; cleanup(): Promise<void> }>
async function createPinnedInputSnapshot(
  filePath: string,
  options: InputSnapshotOptions = {},
): Promise<{ filePath: string; cleanup(): Promise<void> }> {
  const maxInputBytes = options.maxInputBytes ?? MAX_COMPRESSED_DOCX_BYTES
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0) {
    throw new RenderFailure('invalid_arguments', 'input byte limit must be a positive integer')
  }
  const signal = options.signal ?? new AbortController().signal
  const throwIfAborted = () => {
    if (signal.aborted) throw signal.reason
  }
  const abortable = async <T>(operation: Promise<T>): Promise<T> => {
    throwIfAborted()
    let onAbort!: () => void
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([operation, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  const readChunk =
    options.readChunk ??
    ((source: FileHandle, buffer: Buffer, offset: number, length: number, position: number) =>
      source.read(buffer, offset, length, position))
  throwIfAborted()
  await assertNoReparseTraversal(filePath)
  throwIfAborted()
  const before = await lstat(filePath, { bigint: true })
  const source = await open(filePath, 'r')
  let ownedSnapshot: OwnedInputSnapshot | undefined
  try {
    const pinned = await source.stat({ bigint: true })
    if (
      !pinned.isFile() ||
      before.dev !== pinned.dev ||
      before.ino !== pinned.ino ||
      before.size !== pinned.size ||
      before.mtimeNs !== pinned.mtimeNs ||
      before.ctimeNs !== pinned.ctimeNs
    ) {
      throw new RenderFailure('invalid_arguments', 'file_path changed during validation')
    }
    if (pinned.size > BigInt(maxInputBytes)) {
      throw new RenderFailure('invalid_arguments', 'compressed DOCX exceeded input byte limit')
    }
    const bytes = Buffer.allocUnsafe(Number(pinned.size))
    let offset = 0
    while (offset < bytes.byteLength) {
      const { bytesRead } = await abortable(
        readChunk(source, bytes, offset, bytes.byteLength - offset, offset),
      )
      if (bytesRead === 0) {
        throw new RenderFailure('invalid_arguments', 'file_path ended before its pinned size')
      }
      offset += bytesRead
    }
    const trailing = Buffer.allocUnsafe(1)
    const trailingRead = await abortable(readChunk(source, trailing, 0, 1, bytes.byteLength))
    if (trailingRead.bytesRead !== 0) {
      throw new RenderFailure('invalid_arguments', 'file_path grew while being snapshotted')
    }
    const after = await source.stat({ bigint: true })
    if (
      pinned.dev !== after.dev ||
      pinned.ino !== after.ino ||
      pinned.size !== after.size ||
      pinned.mtimeNs !== after.mtimeNs ||
      pinned.ctimeNs !== after.ctimeNs
    ) {
      throw new RenderFailure('invalid_arguments', 'file_path changed while being snapshotted')
    }
    throwIfAborted()
    const snapshotDir = await mkdtemp(join(tmpdir(), 'cata-doc-render-input-'))
    const snapshotDirectory = await lstat(snapshotDir, { bigint: true })
    if (!snapshotDirectory.isDirectory() || snapshotDirectory.isSymbolicLink()) {
      throw new RenderFailure('renderer_crash', 'input snapshot directory was replaced')
    }
    const snapshotPath = join(snapshotDir, 'input.docx')
    ownedSnapshot = {
      directory: snapshotDir,
      directoryIdentity: { dev: snapshotDirectory.dev, ino: snapshotDirectory.ino },
      file: snapshotPath,
    }
    const destination = await open(snapshotPath, 'wx')
    try {
      const snapshotFile = await destination.stat({ bigint: true })
      if (!snapshotFile.isFile()) {
        throw new RenderFailure('renderer_crash', 'input snapshot file was not regular')
      }
      ownedSnapshot.fileIdentity = { dev: snapshotFile.dev, ino: snapshotFile.ino }
      // This mutates a request-owned file, so retain ownership until the write
      // settles instead of abandoning it through a timeout race.
      await destination.writeFile(bytes)
      throwIfAborted()
    } finally {
      await destination.close()
    }
    const owned = ownedSnapshot
    return {
      filePath: snapshotPath,
      cleanup: () => cleanupPinnedInputSnapshot(owned),
    }
  } catch (error: unknown) {
    if (ownedSnapshot) await cleanupPinnedInputSnapshot(ownedSnapshot)
    throw error
  } finally {
    await source.close()
  }
}

async function ensureFinalOutputDirectory(
  outputDir: string,
  createdDirectories: Array<{ path: string; identity: PathIdentity }> = [],
): Promise<boolean> {
  const existing = await lstatOrNull(outputDir)
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new RenderFailure('invalid_arguments', 'output_dir must be a directory')
    }
    return false
  }

  const missing: string[] = []
  let cursor = outputDir
  try {
    let ancestor: Awaited<ReturnType<typeof lstatOrNull>> = existing
    while (!ancestor) {
      missing.push(cursor)
      const parent = dirname(cursor)
      if (parent === cursor) throw new Error('no existing output_dir ancestor')
      cursor = parent
      ancestor = await lstatOrNull(cursor)
    }
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink()) {
      throw new Error('output_dir ancestor is not a directory')
    }
    await assertNoReparseTraversal(cursor)
    for (const path of missing.reverse()) {
      try {
        await mkdir(path)
        createdDirectories.push({ path, identity: await pathIdentity(path) })
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const raced = await lstatOrNull(path)
        if (!raced?.isDirectory() || raced.isSymbolicLink()) {
          throw new Error('output_dir path raced with a non-directory', { cause: error })
        }
      }
      await assertNoReparseTraversal(path)
    }
    return createdDirectories.some(({ path }) => path === outputDir)
  } catch (error: unknown) {
    for (const owned of [...createdDirectories].reverse()) {
      await removeOwnedDirectoryIfEmpty(owned.path, owned.identity)
    }
    throw new RenderFailure('invalid_arguments', `output_dir cannot be created: ${String(error)}`, {
      cause: error,
    })
  }
}

async function createOutputTransaction(
  request: DocumentPageRenderRequest,
  acquisition: { createStageDir?: (path: string) => Promise<unknown> } = {},
): Promise<OutputTransaction> {
  let outputDir: string
  let createdOutputDir: boolean
  const createdDirectories: Array<{ path: string; identity: PathIdentity }> = []
  if (request.output_dir) {
    outputDir = request.output_dir
    await assertNoReparseTraversal(outputDir)
    createdOutputDir = await ensureFinalOutputDirectory(outputDir, createdDirectories)
  } else {
    outputDir = await mkdtemp(join(tmpdir(), 'cata-doc-pages-'))
    createdOutputDir = true
    createdDirectories.push({ path: outputDir, identity: await pathIdentity(outputDir) })
  }

  const lockDir = join(outputDir, '.cata-doc-render.lock')
  const stageDir = join(outputDir, `.cata-doc-render-stage-${randomUUID()}`)
  const outputIdentity = await pathIdentity(outputDir)
  let lockCreated = false
  let lockIdentity: PathIdentity | undefined
  let stageIdentity: PathIdentity | undefined
  try {
    try {
      await mkdir(lockDir)
      lockCreated = true
      lockIdentity = await pathIdentity(lockDir)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new RenderFailure('output_collision', 'output directory is already reserved')
      }
      throw error
    }

    const names = await readdir(outputDir)
    if (
      names.some(
        (name) => /^page-\d+\.png$/i.test(name) || name.startsWith('.cata-doc-render-stage-'),
      )
    ) {
      throw new RenderFailure('output_collision', 'output directory contains renderer-owned names')
    }

    await (acquisition.createStageDir ?? ((path: string) => mkdir(path)))(stageDir)
    stageIdentity = await pathIdentity(stageDir)
    await assertPathIdentity(outputDir, outputIdentity)
    return {
      outputDir: resolve(outputDir),
      outputIdentity,
      createdOutputDir,
      createdDirectories,
      lockDir,
      lockIdentity,
      stageDir,
      stageIdentity,
      staged: [],
      published: [],
    }
  } catch (error: unknown) {
    if (stageIdentity) await removeOwnedDirectoryIfEmpty(stageDir, stageIdentity)
    if (lockCreated && lockIdentity) await removeOwnedDirectoryIfEmpty(lockDir, lockIdentity)
    for (const owned of [...createdDirectories].reverse()) {
      await removeOwnedDirectoryIfEmpty(owned.path, owned.identity)
    }
    throw error
  }
}

function hasValidPngHeader(bytes: Buffer): boolean {
  if (bytes.length < 33) return false
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return (
    bytes.subarray(0, 8).equals(signature) &&
    bytes.toString('ascii', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) > 0 &&
    bytes.readUInt32BE(20) > 0
  )
}

function normalizePages(pages: RenderedDocumentPage[]): RenderedDocumentPage[] {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new RenderFailure('malformed_capture', 'renderer returned no pages')
  }
  const ordered = [...pages].sort((left, right) => left.page - right.page)
  for (let index = 0; index < ordered.length; index += 1) {
    const page = ordered[index]
    if (
      !page ||
      page.page !== index + 1 ||
      !Buffer.isBuffer(page.png) ||
      !hasValidPngHeader(page.png)
    ) {
      throw new RenderFailure('malformed_capture', 'renderer returned malformed page PNG data')
    }
  }
  return ordered
}

async function pathExists(path: string): Promise<boolean> {
  return (await lstatOrNull(path)) !== null
}

async function publishPages(
  transaction: OutputTransaction,
  pages: RenderedDocumentPage[],
): Promise<string[]> {
  await assertPathIdentity(transaction.outputDir, transaction.outputIdentity)
  await assertPathIdentity(transaction.stageDir, transaction.stageIdentity)
  const outputs = pages.map((page) => join(transaction.outputDir, `page-${page.page}.png`))
  if ((await Promise.all(outputs.map(pathExists))).some(Boolean)) {
    throw new RenderFailure('output_collision', 'a target page image already exists')
  }

  for (const page of pages) {
    const staged = join(transaction.stageDir, `page-${page.page}.png`)
    transaction.staged.push(staged)
    await writeFile(staged, page.png, { flag: 'wx' })
  }
  if ((await Promise.all(outputs.map(pathExists))).some(Boolean)) {
    throw new RenderFailure('output_collision', 'a target page image appeared during rendering')
  }

  for (let index = 0; index < pages.length; index += 1) {
    await assertPathIdentity(transaction.outputDir, transaction.outputIdentity)
    await publishStagedFileExclusive(transaction.staged[index], outputs[index])
    transaction.published.push({ path: outputs[index], staged: transaction.staged[index] })
  }
  return outputs.map((path) => resolve(path))
}

async function publishStagedFileExclusive(staged: string, target: string): Promise<void> {
  // Stage and target share the output directory's volume. link() publishes
  // exclusively and never replaces a target created after the collision check.
  await link(staged, target)
}

async function unlinkIfSameFileIdentity(path: string, staged: string): Promise<void> {
  try {
    // Keeping the stage hard-link alive prevents its inode from being recycled
    // while rollback compares it with a possibly replaced target.
    const [candidate, owned] = await Promise.all([
      lstat(path, { bigint: true }),
      lstat(staged, { bigint: true }),
    ])
    if (candidate.dev === owned.dev && candidate.ino === owned.ino) await unlink(path)
  } catch {
    // Cleanup is best effort and must never broaden beyond a verified request-owned file.
  }
}

async function removeOwnedDirectoryIfEmpty(path: string, expected: PathIdentity): Promise<void> {
  try {
    const entry = await lstat(path, { bigint: true })
    if (
      entry.dev === expected.dev &&
      entry.ino === expected.ino &&
      entry.isDirectory() &&
      !entry.isSymbolicLink() &&
      (await readdir(path)).length === 0
    ) {
      await rmdir(path)
    }
  } catch {
    // Never recursively remove unresolved paths.
  }
}

async function cleanupOutputTransaction(
  transaction: OutputTransaction,
  success: boolean,
): Promise<void> {
  if (!success) {
    await Promise.all(
      transaction.published.map(({ path, staged }) => unlinkIfSameFileIdentity(path, staged)),
    )
  }
  await Promise.all(transaction.staged.filter(Boolean).map((path) => unlink(path).catch(() => {})))
  await removeOwnedDirectoryIfEmpty(transaction.stageDir, transaction.stageIdentity)
  await removeOwnedDirectoryIfEmpty(transaction.lockDir, transaction.lockIdentity)
  if (!success && transaction.createdDirectories.length > 0) {
    for (const owned of [...transaction.createdDirectories].reverse()) {
      await removeOwnedDirectoryIfEmpty(owned.path, owned.identity)
    }
  }
}

export async function prepareRenderedDocumentPagePublication(
  requestValue: unknown,
  pagesValue: RenderedDocumentPage[],
): Promise<{
  response: DocumentPageRenderResponse
  commit(): Promise<void>
  rollback(): Promise<void>
}> {
  let transaction: OutputTransaction | undefined
  try {
    const request = decodeRequest(requestValue)
    transaction = await createOutputTransaction(request)
    const pages = normalizePages(pagesValue)
    const images = await publishPages(transaction, pages)
    let settled = false
    return {
      response: { protocol_version: 1, images, count: images.length },
      async commit() {
        if (settled) return
        settled = true
        await cleanupOutputTransaction(transaction as OutputTransaction, true)
      },
      async rollback() {
        if (settled) return
        settled = true
        await cleanupOutputTransaction(transaction as OutputTransaction, false)
      },
    }
  } catch (error: unknown) {
    if (transaction) await cleanupOutputTransaction(transaction, false)
    let response: DocumentPageRenderResponse
    if (error instanceof RenderFailure) response = failure(error.code, error.message)
    else {
      const code = (error as NodeJS.ErrnoException)?.code
      response =
        code === 'EEXIST'
          ? failure('output_collision', 'output publication collided')
          : failure('renderer_crash', `document renderer failed: ${String(error)}`)
    }
    return { response, commit: async () => {}, rollback: async () => {} }
  }
}

export async function executeDocumentPageRender(
  requestValue: unknown,
  compositor: DocumentPageCompositor,
  options: ExecuteOptions = {},
): Promise<DocumentPageRenderResponse> {
  let transaction: OutputTransaction | undefined
  let inputSnapshot: Awaited<ReturnType<typeof createPinnedInputSnapshot>> | undefined
  let success = false
  const timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MILLISECONDS) {
    return failure('invalid_arguments', 'timeout must be a positive integer')
  }
  const abort = new AbortController()
  const timeoutError = new RenderFailure('render_timeout', 'document rendering timed out')
  const timer = setTimeout(() => abort.abort(timeoutError), timeoutMs)
  timer.unref?.()
  const abortable = async <T>(operation: Promise<T>): Promise<T> => {
    if (abort.signal.aborted) throw abort.signal.reason
    let onAbort!: () => void
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abort.signal.reason)
      abort.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([operation, aborted])
    } finally {
      abort.signal.removeEventListener('abort', onAbort)
    }
  }
  try {
    const request = decodeRequest(requestValue)
    const format = await validateInputPath(request)
    if (abort.signal.aborted) throw abort.signal.reason
    if (format === 'doc') {
      throw new RenderFailure(
        'legacy_doc_converter_unavailable',
        'no project-owned legacy .doc converter is available',
      )
    }
    inputSnapshot = await (
      options.createInputSnapshot ??
      ((filePath, signal) => createPinnedInputSnapshot(filePath, { signal }))
    )(request.file_path, abort.signal)
    if (abort.signal.aborted) throw abort.signal.reason
    transaction = await (options.createOutputTransaction ?? createOutputTransaction)(request)
    if (abort.signal.aborted) throw abort.signal.reason
    const pages = normalizePages(
      await abortable(compositor.render(inputSnapshot.filePath, abort.signal)),
    )
    const images = await (options.publishPages ?? publishPages)(transaction, pages)
    if (abort.signal.aborted) throw abort.signal.reason
    success = true
    return { protocol_version: 1, images, count: images.length }
  } catch (error: unknown) {
    if (abort.signal.aborted) return failure('render_timeout', timeoutError.message)
    if (error instanceof RenderFailure) return failure(error.code, error.message)
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST') return failure('output_collision', 'output publication collided')
    return failure('renderer_crash', `document renderer failed: ${String(error)}`)
  } finally {
    clearTimeout(timer)
    try {
      if (transaction) await cleanupOutputTransaction(transaction, success)
    } finally {
      await inputSnapshot?.cleanup()
    }
  }
}

export const documentPageRenderInternals = {
  cleanupPinnedInputSnapshot,
  createOutputTransaction,
  createPinnedInputSnapshot,
  decodeRequest,
  ensureFinalOutputDirectory,
  hasValidPngHeader,
  publishPages,
  publishStagedFileExclusive,
  unlinkIfSameFileIdentity,
}
