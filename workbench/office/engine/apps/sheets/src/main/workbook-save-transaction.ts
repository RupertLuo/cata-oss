import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import {
  validatedReplace,
  type ValidatedReplaceOptions,
  type ValidatedReplaceOutcome,
} from '@genoffice/electron-utils'
import type { OfficeResult } from '@genoffice/office-runtime'

import type { WorkbookFile, WorkbookSaveResult } from '../shared/desktop-api'
import { sheetsDiagnostic } from './sheets-diagnostics'
import {
  openWorkbookSession,
  sidecarOpenResultSchema,
  type WorkbookSessionLifecycleHooks,
  type WorkbookSessionInfo,
} from './workbook-session-open'
import { validateXlsxPackage } from './xlsx-package-validation'
import {
  assertWorkbookSourceUnchanged,
  createVerifiedWorkbookSource,
  sameWorkbookFile,
  WorkbookSourceModifiedError,
  type VerifiedWorkbookSource,
} from './verified-workbook-source'

export interface WorkbookSaveMutation {
  readonly touchedEntries: readonly string[]
  readonly removedEntries: readonly string[]
  readonly addedEntries: readonly string[]
}

interface WorkbookSaveClient {
  open(path: string): Promise<unknown>
  close(sessionId: string): Promise<void>
}

type ReplaceTarget = (
  options: ValidatedReplaceOptions<WorkbookSaveMutation>,
) => Promise<OfficeResult<ValidatedReplaceOutcome<WorkbookSaveMutation>>>

export interface WorkbookSaveTransactionOptions {
  readonly client: WorkbookSaveClient
  readonly sessions: Map<string, WorkbookSessionInfo>
  readonly sessionId: string
  readonly targetPath: string
  readonly operation: 'save' | 'save-as'
  readonly generate: (tempPath: string, verifiedSourcePath: string) => Promise<WorkbookSaveMutation>
  readonly replaceTarget?: ReplaceTarget
  readonly readBytes?: (path: string) => Promise<Uint8Array>
  readonly validatePackage?: typeof validateXlsxPackage
  readonly openFinal?: (targetPath: string) => Promise<WorkbookFile>
  readonly createVerifiedSource?: (
    sourcePath: string,
    expectedSha256: string,
  ) => Promise<VerifiedWorkbookSource>
  readonly reportCleanupError?: (error: unknown) => void
  readonly lifecycle?: WorkbookSessionLifecycleHooks
}

export interface WorkbookSaveCompletionEffects {
  readonly targetPath: string
  readonly notifyOpened: (targetPath: string) => void
  readonly clearRecovery: (targetPath: string) => void
  readonly previousRecoveryPath?: string
}

export function applyWorkbookSaveCompletionEffects(
  result: WorkbookSaveResult,
  effects: WorkbookSaveCompletionEffects,
): void {
  const committedReloadFailure =
    result.status === 'failed' &&
    result.error.code === 'SAVE_RELOAD_FAILED' &&
    result.error.targetChanged === true
  if (result.status !== 'success' && !committedReloadFailure) return
  if (result.status === 'success') {
    try {
      effects.notifyOpened(effects.targetPath)
    } catch {
      // A shell notification is non-critical after the save transaction committed.
    }
  }
  try {
    effects.clearRecovery(effects.targetPath)
    if (effects.previousRecoveryPath !== undefined) {
      effects.clearRecovery(effects.previousRecoveryPath)
    }
  } catch {
    // Recovery cleanup is best-effort and must not downgrade a committed save.
  }
}

export async function saveWorkbookTransaction(
  options: WorkbookSaveTransactionOptions,
): Promise<WorkbookSaveResult> {
  const session = options.sessions.get(options.sessionId)
  if (!session) {
    return {
      status: 'failed',
      error: {
        ...sheetsDiagnostic(new Error('Unknown workbook session.'), options.operation, 'route', {}),
        code: 'SESSION_STALE',
        message: 'The spreadsheet session is no longer available.',
        targetChanged: false,
      },
    }
  }

  if (session.pendingReload !== undefined) {
    return retryCommittedWorkbookReload(options, session)
  }

  const readBytes = options.readBytes ?? readFile
  const validatePackage = options.validatePackage ?? validateXlsxPackage
  const replaceTarget = options.replaceTarget ?? validatedReplace
  const createVerifiedSource = options.createVerifiedSource ?? createVerifiedWorkbookSource
  let verifiedSource
  try {
    verifiedSource = await createVerifiedSource(session.path, session.sha256)
  } catch (error) {
    if (error instanceof WorkbookSourceModifiedError) {
      return sourceModifiedResult(options)
    }
    throw error
  }
  const targetIsSource = await sameWorkbookFile(session.path, options.targetPath)
  let validationCauseCode:
    'PACKAGE_ENCRYPTED' | 'PACKAGE_INVALID' | 'PACKAGE_PART_MISSING' | undefined
  let sourceChangedDuringGeneration = false
  let committedSha256: string | undefined

  let replaced: OfficeResult<ValidatedReplaceOutcome<WorkbookSaveMutation>>
  try {
    replaced = await replaceTarget({
      targetPath: options.targetPath,
      module: 'sheets',
      operation: options.operation,
      ...(targetIsSource ? { expectedSourceSha256: session.sha256 } : {}),
      generate: (tempPath) => options.generate(tempPath, verifiedSource.path),
      validate: async (tempPath) => {
        const bytes = await readBytes(tempPath)
        committedSha256 = sha256(bytes)
        const packageResult = await validatePackage(bytes)
        if (packageResult.status === 'failed') {
          if (
            packageResult.error.code === 'PACKAGE_ENCRYPTED' ||
            packageResult.error.code === 'PACKAGE_INVALID' ||
            packageResult.error.code === 'PACKAGE_PART_MISSING'
          ) {
            validationCauseCode = packageResult.error.code
          }
          throw new Error(packageResult.error.message)
        }
        if (packageResult.status === 'canceled') {
          throw new Error('XLSX package validation was unexpectedly canceled.')
        }
        await validateTemporarySidecarSession(options.client, tempPath, options.lifecycle)
        try {
          await assertWorkbookSourceUnchanged(session.path, session.sha256)
        } catch (error) {
          if (error instanceof WorkbookSourceModifiedError) sourceChangedDuringGeneration = true
          throw error
        }
      },
    })
  } finally {
    await verifiedSource.cleanup().catch((error: unknown) => {
      reportSnapshotCleanupFailure(error, options.reportCleanupError)
    })
  }

  if (replaced.status !== 'success') {
    if (sourceChangedDuringGeneration) return sourceModifiedResult(options)
    if (
      replaced.status === 'failed' &&
      replaced.error.code === 'SAVE_VERIFY_FAILED' &&
      validationCauseCode !== undefined
    ) {
      return {
        status: 'failed',
        error: {
          ...replaced.error,
          context: { ...replaced.error.context, causeCode: validationCauseCode },
        },
      }
    }
    return replaced
  }

  if (committedSha256 === undefined) {
    throw new Error('The committed workbook candidate has no verified identity.')
  }
  const pendingSession: WorkbookSessionInfo = {
    ...session,
    pendingReload: {
      targetPath: options.targetPath,
      operation: options.operation,
      touchedEntries: [...replaced.value.generated.touchedEntries],
      committedSha256,
    },
  }
  options.sessions.set(options.sessionId, pendingSession)
  return retryCommittedWorkbookReload(options, pendingSession)
}

async function retryCommittedWorkbookReload(
  options: WorkbookSaveTransactionOptions,
  session: WorkbookSessionInfo,
): Promise<WorkbookSaveResult> {
  const pending = session.pendingReload
  if (!pending) throw new Error('Missing pending workbook reload metadata.')
  const existingSessionIds = new Set(options.sessions.keys())
  const readBytes = options.readBytes ?? readFile
  let targetBytes: Uint8Array
  try {
    targetBytes = await readBytes(pending.targetPath)
  } catch (error) {
    return committedReloadFailedResult(options.sessionId, pending.operation, error)
  }
  if (sha256(targetBytes) !== pending.committedSha256) {
    return committedTargetModifiedResult(options.sessionId, pending.operation)
  }
  let finalFile: WorkbookFile
  try {
    finalFile = await (options.openFinal
      ? options.openFinal(pending.targetPath)
      : openWorkbookSession(
          options.client,
          pending.targetPath,
          options.sessions,
          undefined,
          undefined,
          options.lifecycle,
        ))
  } catch (error) {
    await closeNewSessions(options.client, options.sessions, existingSessionIds, options.lifecycle)
    return committedReloadFailedResult(options.sessionId, pending.operation, error)
  }
  if (finalFile.sha256 !== pending.committedSha256) {
    await closeNewSessions(options.client, options.sessions, existingSessionIds, options.lifecycle)
    return committedTargetModifiedResult(options.sessionId, pending.operation)
  }

  await installFinalSession(options, finalFile, pending.targetPath)
  return {
    status: 'success',
    file: finalFile,
    touchedEntries: [...pending.touchedEntries],
    warnings: [],
  }
}

function committedReloadFailedResult(
  sessionId: string,
  operation: 'save' | 'save-as',
  error: unknown,
): WorkbookSaveResult {
  return {
    status: 'failed',
    error: {
      ...sheetsDiagnostic(error, operation, 'reload', { sessionId }),
      code: 'SAVE_RELOAD_FAILED',
      message: 'The spreadsheet was saved, but it could not be reopened. Retry Save to reopen it.',
      recoverable: true,
      actions: ['retry', 'reload'],
      targetChanged: true,
    },
  }
}

function committedTargetModifiedResult(
  sessionId: string,
  operation: 'save' | 'save-as',
): WorkbookSaveResult {
  return {
    status: 'failed',
    error: {
      ...sheetsDiagnostic(
        new Error('Committed target identity mismatch.'),
        operation,
        'external-check',
        {
          sessionId,
        },
      ),
      code: 'SAVE_EXTERNAL_MODIFIED',
      message: 'The saved spreadsheet changed outside GenOffice and was not reopened.',
      recoverable: true,
      actions: ['retry', 'reload'],
      targetChanged: true,
    },
  }
}

async function installFinalSession(
  options: Pick<WorkbookSaveTransactionOptions, 'client' | 'sessionId' | 'sessions'>,
  finalFile: WorkbookFile,
  targetPath: string,
): Promise<void> {
  options.sessions.set(finalFile.sessionId, {
    path: targetPath,
    sha256: finalFile.sha256,
    sheetNames: new Map(finalFile.sheets.map((sheet) => [sheet.id, sheet.name])),
  })
  if (finalFile.sessionId !== options.sessionId) {
    options.sessions.delete(options.sessionId)
    await options.client.close(options.sessionId).catch(() => undefined)
  }
}

async function validateTemporarySidecarSession(
  client: WorkbookSaveClient,
  tempPath: string,
  lifecycle?: WorkbookSessionLifecycleHooks,
): Promise<void> {
  let sessionId: string | undefined
  let lifecycleOpened = false
  try {
    const opened = await client.open(tempPath)
    sessionId = temporarySessionId(opened)
    const parsed = sidecarOpenResultSchema.parse(opened)
    lifecycleOpened = lifecycle?.onOpened !== undefined
    lifecycle?.onOpened?.(parsed.sessionId, {
      path: tempPath,
      sha256: '',
      sheetNames: new Map(parsed.sheets.map((sheet) => [sheet.id, sheet.name])),
    })
  } finally {
    if (sessionId !== undefined) {
      try {
        await client.close(sessionId)
      } finally {
        if (lifecycleOpened) lifecycle?.onClosed?.(sessionId)
      }
    }
  }
}

function temporarySessionId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const sessionId = (value as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' ? sessionId : undefined
}

async function closeNewSessions(
  client: WorkbookSaveClient,
  sessions: Map<string, WorkbookSessionInfo>,
  existingSessionIds: ReadonlySet<string>,
  lifecycle?: WorkbookSessionLifecycleHooks,
): Promise<void> {
  for (const sessionId of sessions.keys()) {
    if (existingSessionIds.has(sessionId)) continue
    sessions.delete(sessionId)
    await client.close(sessionId).catch(() => undefined)
    lifecycle?.onClosed?.(sessionId)
  }
}

function sourceModifiedResult(
  options: Pick<WorkbookSaveTransactionOptions, 'operation' | 'sessionId'>,
): WorkbookSaveResult {
  return {
    status: 'failed',
    error: {
      ...sheetsDiagnostic(new WorkbookSourceModifiedError(), options.operation, 'external-check', {
        sessionId: options.sessionId,
      }),
      code: 'SAVE_EXTERNAL_MODIFIED',
      message: 'The source spreadsheet changed outside GenOffice.',
      recoverable: true,
      actions: ['overwrite', 'reload', 'save-as'],
      targetChanged: false,
    },
  }
}

function reportSnapshotCleanupFailure(
  error: unknown,
  reporter: ((error: unknown) => void) | undefined,
): void {
  try {
    if (reporter) {
      reporter(error)
      return
    }
    console.warn('[sheets] verified save snapshot cleanup failed.', safeErrorCode(error))
  } catch {
    // Cleanup diagnostics must never replace the already-determined save outcome.
  }
}

function safeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'UNKNOWN'
  const code = (error as { code?: unknown }).code
  return code === 'EBUSY' ||
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'ENOTEMPTY' ||
    code === 'ENOENT'
    ? code
    : 'UNKNOWN'
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
