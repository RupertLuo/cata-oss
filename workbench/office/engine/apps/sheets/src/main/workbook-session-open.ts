import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { workbookFileSchema, type WorkbookFile } from '../shared/desktop-api'
import { validateXlsxPackage } from './xlsx-package-validation'

export const sidecarOpenResultSchema = workbookFileSchema.omit({
  path: true,
  sha256: true,
  readOnly: true,
  needsSaveAs: true,
})

export interface WorkbookSessionInfo {
  readonly path: string
  readonly sha256: string
  readonly sheetNames: ReadonlyMap<string, string>
  readonly suggestSaveAs?: string
  readonly csvImport?: boolean
  readonly pendingReload?: PendingWorkbookReload
}

export interface PendingWorkbookReload {
  readonly targetPath: string
  readonly operation: 'save' | 'save-as'
  readonly touchedEntries: readonly string[]
  readonly committedSha256: string
}

interface WorkbookOpenSidecar {
  open(path: string): Promise<unknown>
  close?(sessionId: string): Promise<void>
}

export interface WorkbookSessionLifecycleHooks {
  onOpened?(sessionId: string, session: WorkbookSessionInfo): void
  onClosed?(sessionId: string): void
}

export async function openWorkbookSession(
  client: WorkbookOpenSidecar,
  sourcePath: string,
  sessions: Map<string, WorkbookSessionInfo>,
  suggestSaveAs?: string,
  csvImport?: boolean,
  lifecycle?: WorkbookSessionLifecycleHooks,
): Promise<WorkbookFile> {
  const bytes = await readFile(sourcePath)
  return openWorkbookBytesSessionInternal(
    client,
    bytes,
    basename(sourcePath),
    sourcePath,
    sessions,
    suggestSaveAs,
    csvImport,
    lifecycle,
    true,
  )
}

export async function openWorkbookBytesSession(
  client: WorkbookOpenSidecar,
  bytes: Uint8Array,
  displayName: string,
  sessions: Map<string, WorkbookSessionInfo>,
  lifecycle?: WorkbookSessionLifecycleHooks,
): Promise<WorkbookFile> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    typeof displayName !== 'string' ||
    displayName.length === 0 ||
    displayName.length > 255 ||
    /[\\/]/.test(displayName)
  ) {
    throw new TypeError('embedded workbook source is invalid')
  }
  return openWorkbookBytesSessionInternal(
    client,
    bytes,
    displayName,
    `cata-office:embedded/${displayName}`,
    sessions,
    undefined,
    undefined,
    lifecycle,
    false,
  )
}

async function openWorkbookBytesSessionInternal(
  client: WorkbookOpenSidecar,
  bytes: Uint8Array,
  displayName: string,
  sourcePath: string,
  sessions: Map<string, WorkbookSessionInfo>,
  suggestSaveAs?: string,
  csvImport?: boolean,
  lifecycle?: WorkbookSessionLifecycleHooks,
  exposePath = true,
): Promise<WorkbookFile> {
  const digest = createHash('sha256').update(bytes).digest('hex')
  const validation = await validateXlsxPackage(bytes)
  if (validation.status === 'failed') throw validation.error
  if (validation.status === 'canceled') {
    throw new Error('XLSX package validation was unexpectedly canceled.')
  }

  const snapshotDirectory = await mkdtemp(join(tmpdir(), 'genoffice-sheets-open-'))
  const snapshotPath = join(snapshotDirectory, `${randomUUID()}.xlsx`)
  let opened: ReturnType<typeof sidecarOpenResultSchema.parse> | undefined
  let openedSessionId: string | undefined
  let openedSession: WorkbookSessionInfo | undefined
  let lifecycleOpened = false
  let openFailed = false
  let openFailure: unknown
  try {
    await chmod(snapshotDirectory, 0o700)
    await writeFile(snapshotPath, bytes, { flag: 'wx', mode: 0o600 })
    await chmod(snapshotPath, 0o600)
    const rawOpened = await client.open(snapshotPath)
    openedSessionId = sessionIdFromUnknown(rawOpened)
    opened = sidecarOpenResultSchema.parse(rawOpened)
    openedSession = {
      path: sourcePath,
      sha256: digest,
      sheetNames: new Map(opened.sheets.map((sheet) => [sheet.id, sheet.name])),
      ...(suggestSaveAs === undefined ? {} : { suggestSaveAs }),
      ...(csvImport ? { csvImport } : {}),
    }
    lifecycleOpened = lifecycle?.onOpened !== undefined
    lifecycle?.onOpened?.(opened.sessionId, openedSession)
  } catch (error) {
    openFailed = true
    openFailure = error
    if (openedSessionId !== undefined) {
      await client.close?.(openedSessionId).catch(() => undefined)
      if (lifecycleOpened) lifecycle?.onClosed?.(openedSessionId)
    }
  }
  try {
    await removeSnapshot(snapshotPath, snapshotDirectory)
  } catch (error) {
    if (opened) await client.close?.(opened.sessionId).catch(() => undefined)
    if (opened && lifecycleOpened) lifecycle?.onClosed?.(opened.sessionId)
    throw error
  }
  if (openFailed) throw openFailure
  if (!opened) throw new Error('The sidecar returned no workbook session.')
  if (!openedSession) throw new Error('The sidecar returned no workbook session metadata.')
  sessions.set(opened.sessionId, openedSession)
  return workbookFileSchema.parse({
    ...opened,
    name: displayName,
    ...(exposePath ? { path: sourcePath } : {}),
    sha256: digest,
    readOnly: false,
    needsSaveAs: suggestSaveAs !== undefined,
  })
}

async function removeSnapshot(snapshotPath: string, snapshotDirectory: string): Promise<void> {
  let failure: unknown
  try {
    await unlink(snapshotPath)
  } catch (error) {
    if (!isMissing(error)) failure = error
  }
  try {
    await rmdir(snapshotDirectory)
  } catch (error) {
    if (!isMissing(error) && failure === undefined) failure = error
  }
  if (failure !== undefined) throw failure
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function sessionIdFromUnknown(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const sessionId = (value as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' ? sessionId : undefined
}
