import { createHash } from 'node:crypto'
import { link, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import JSZip from 'jszip'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { validatedReplace } from '@genoffice/electron-utils'
import type { ArchiveEntry } from '../src/gateway/xlsx-package-io'
import { assertManifestPreserved, saveWorkbookViaSidecar } from '../src/gateway/xlsx-package-io'
import {
  applyWorkbookSaveCompletionEffects,
  saveWorkbookTransaction,
  type WorkbookSaveTransactionOptions,
} from '../src/main/workbook-save-transaction'
import type { WorkbookSessionInfo } from '../src/main/workbook-session-open'
import { sameWorkbookFile } from '../src/main/verified-workbook-source'
import type { WorkbookFile } from '../src/shared/desktop-api'
import { XlsxSidecarClient } from '../src/main/xlsx-sidecar-client'
import { buildEditFixture } from './fixture-builder'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) }
})

describe('saveWorkbookTransaction', () => {
  const transactionDirectories: string[] = []

  afterAll(async () => {
    await Promise.all(
      transactionDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
    )
  })

  it('keeps the target byte-identical when temporary generation fails', async () => {
    const harness = await transactionHarness({
      generate: async (tempPath) => {
        await writeFile(tempPath, 'partial candidate')
        throw new Error('generator failed')
      },
    })

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_TEMP_WRITE_FAILED', targetChanged: false },
    })
    expect(await readFile(harness.targetPath)).toEqual(harness.originalBytes)
    expect(harness.client.open).not.toHaveBeenCalled()
    expect(harness.openFinal).not.toHaveBeenCalled()
  })

  it('keeps the target byte-identical and reports the package cause when archive validation fails', async () => {
    const harness = await transactionHarness({
      generate: async (tempPath) => {
        await writeFile(tempPath, 'not an XLSX')
        return mutation()
      },
    })

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'failed',
      error: {
        code: 'SAVE_VERIFY_FAILED',
        targetChanged: false,
        context: { causeCode: 'PACKAGE_INVALID' },
      },
    })
    if (result.status === 'failed') expect(result.error.context).not.toHaveProperty('osCode')
    expect(await readFile(harness.targetPath)).toEqual(harness.originalBytes)
    expect(harness.client.open).not.toHaveBeenCalled()
  })

  it('closes a temporary sidecar session when candidate schema validation fails', async () => {
    const harness = await transactionHarness()
    harness.client.open.mockResolvedValue({ sessionId: TEMP_SESSION_ID, invalid: true })

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_VERIFY_FAILED', targetChanged: false },
    })
    expect(harness.client.close).toHaveBeenCalledWith(TEMP_SESSION_ID)
    expect(await readFile(harness.targetPath)).toEqual(harness.originalBytes)
  })

  it('registers and retires the candidate sidecar session around validation', async () => {
    const harness = await transactionHarness()
    const lifecycleEvents: string[] = []

    const result = await saveWorkbookTransaction({
      ...harness.options,
      lifecycle: {
        onOpened: (sessionId) => lifecycleEvents.push(`opened:${sessionId}`),
        onClosed: (sessionId) => lifecycleEvents.push(`closed:${sessionId}`),
      },
    })

    expect(result.status).toBe('success')
    expect(lifecycleEvents).toEqual([`opened:${TEMP_SESSION_ID}`, `closed:${TEMP_SESSION_ID}`])
  })

  it.each(['save', 'save-as'] as const)(
    'rejects a stale source before %s generation',
    async (operation) => {
      const harness = await transactionHarness({
        sourceSha256: '0'.repeat(64),
        saveAs: operation === 'save-as',
      })

      const result = await saveWorkbookTransaction(harness.options)

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'SAVE_EXTERNAL_MODIFIED', targetChanged: false },
      })
      expect(harness.client.open).not.toHaveBeenCalled()
      expect(harness.events).toEqual([])
      expect(await readFile(harness.targetPath)).toEqual(
        operation === 'save' ? harness.originalBytes : harness.targetOriginalBytes,
      )
    },
  )

  it.each(['save', 'save-as'] as const)(
    'uses an immutable source snapshot and rejects a source changed during %s generation',
    async (operation) => {
      const harness = await transactionHarness({ saveAs: operation === 'save-as' })
      const externallyModified = Buffer.from('external source modification')
      let generatedFrom: string | undefined
      harness.options = {
        ...harness.options,
        generate: async (tempPath, verifiedSourcePath) => {
          generatedFrom = verifiedSourcePath
          expect(await readFile(verifiedSourcePath)).toEqual(harness.originalBytes)
          await writeFile(harness.sourcePath, externallyModified)
          expect(await readFile(verifiedSourcePath)).toEqual(harness.originalBytes)
          await writeFile(tempPath, harness.candidateBytes)
          return mutation()
        },
      }

      const result = await saveWorkbookTransaction(harness.options)

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'SAVE_EXTERNAL_MODIFIED', targetChanged: false },
      })
      expect(generatedFrom).toBeDefined()
      expect(generatedFrom).not.toBe(harness.sourcePath)
      await expect(readFile(generatedFrom!)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(harness.sourcePath)).toEqual(externallyModified)
      if (operation === 'save-as') {
        expect(await readFile(harness.targetPath)).toEqual(harness.targetOriginalBytes)
      }
      expect(harness.openFinal).not.toHaveBeenCalled()
    },
  )

  it('recognizes hard-linked paths as the same workbook identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sheets-same-workbook-'))
    transactionDirectories.push(directory)
    const sourcePath = join(directory, 'source.xlsx')
    const aliasPath = join(directory, 'alias.xlsx')
    await writeFile(sourcePath, 'same inode')
    await link(sourcePath, aliasPath)

    await expect(sameWorkbookFile(sourcePath, aliasPath)).resolves.toBe(true)
  })

  it('arms the target hash gate for a hard-linked save target alias', async () => {
    const harness = await transactionHarness()
    const aliasPath = join(harness.path, 'hard-link-alias.xlsx')
    await link(harness.sourcePath, aliasPath)
    const replaceTarget = vi.fn<NonNullable<WorkbookSaveTransactionOptions['replaceTarget']>>(
      async (options) => {
        expect(options.expectedSourceSha256).toBe(sha256(harness.originalBytes))
        return { status: 'canceled' }
      },
    )

    await expect(
      saveWorkbookTransaction({ ...harness.options, targetPath: aliasPath, replaceTarget }),
    ).resolves.toEqual({ status: 'canceled' })
    expect(replaceTarget).toHaveBeenCalledOnce()
  })

  it('does not treat distinct existing files as the same workbook identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sheets-distinct-workbook-'))
    transactionDirectories.push(directory)
    const left = join(directory, 'left.xlsx')
    const right = join(directory, 'right.xlsx')
    await writeFile(left, 'left')
    await writeFile(right, 'right')

    await expect(sameWorkbookFile(left, right)).resolves.toBe(false)
  })

  it.each([
    ['win32', 'C:\\Docs\\Report.xlsx', 'c:\\docs\\REPORT.xlsx', true],
    ['darwin', '/Users/Me/Report.xlsx', '/users/me/report.xlsx', true],
    ['linux', '/home/Me/Report.xlsx', '/home/me/report.xlsx', false],
  ] as const)(
    'uses the %s path identity fallback when stat is unavailable',
    async (platform, left, right, expected) => {
      await expect(
        sameWorkbookFile(left, right, {
          platform,
          stat: async () => {
            throw Object.assign(new Error('unavailable'), { code: 'ENOENT' })
          },
        }),
      ).resolves.toBe(expected)
    },
  )

  it('keeps the target byte-identical when atomic replacement fails', async () => {
    const harness = await transactionHarness({
      replaceTarget: (options) =>
        validatedReplace(options, {
          rename: async () => {
            throw Object.assign(new Error('replace failed'), { code: 'EIO' })
          },
        }),
    })

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_REPLACE_FAILED', targetChanged: false },
    })
    expect(await readFile(harness.targetPath)).toEqual(harness.originalBytes)
    expect(harness.openFinal).not.toHaveBeenCalled()
  })

  it('continues final open after committed replacement when source snapshot cleanup fails', async () => {
    const harness = await transactionHarness()
    const cleanupError = Object.assign(new Error('snapshot locked by antivirus'), { code: 'EBUSY' })
    const cleanup = vi.fn().mockRejectedValue(cleanupError)
    const reportCleanupError = vi.fn(() => {
      throw new Error('cleanup reporter failed')
    })
    harness.options = {
      ...harness.options,
      createVerifiedSource: async () => ({ path: harness.sourcePath, cleanup }),
      reportCleanupError,
    }

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({ status: 'success', file: { sessionId: FINAL_SESSION_ID } })
    expect(harness.events.filter((event) => event === 'generate')).toHaveLength(1)
    expect(harness.openFinal).toHaveBeenCalledOnce()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(reportCleanupError).toHaveBeenCalledWith(cleanupError)
  })

  it('logs only a fixed message and safe code for default snapshot cleanup reporting', async () => {
    const harness = await transactionHarness()
    const cleanupError = Object.assign(
      new Error(`snapshot locked at ${join(harness.path, 'private-source.xlsx')}`),
      { code: 'EBUSY' },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    harness.options = {
      ...harness.options,
      createVerifiedSource: async () => ({
        path: harness.sourcePath,
        cleanup: vi.fn().mockRejectedValue(cleanupError),
      }),
    }

    await expect(saveWorkbookTransaction(harness.options)).resolves.toMatchObject({
      status: 'success',
    })

    expect(warn).toHaveBeenCalledWith('[sheets] verified save snapshot cleanup failed.', 'EBUSY')
    expect(warn.mock.calls.flat().join(' ')).not.toContain(harness.path)
    warn.mockRestore()
  })

  it('retries only final open after a committed non-idempotent save', async () => {
    const harness = await transactionHarness()
    let insertRowGenerations = 0
    harness.options = {
      ...harness.options,
      generate: async (tempPath, verifiedSourcePath) => {
        insertRowGenerations += 1
        expect(await readFile(verifiedSourcePath)).toEqual(harness.originalBytes)
        await writeFile(tempPath, harness.candidateBytes)
        return mutation()
      },
    }
    harness.openFinal
      .mockRejectedValueOnce(new Error('first final session failed'))
      .mockRejectedValueOnce(new Error('second final session failed'))

    const failed = await saveWorkbookTransaction(harness.options)

    expect(failed).toMatchObject({
      status: 'failed',
      error: {
        code: 'SAVE_RELOAD_FAILED',
        stage: 'reload',
        recoverable: true,
        targetChanged: true,
      },
    })
    expect(await readFile(harness.targetPath)).toEqual(harness.candidateBytes)
    expect(harness.sessions.has(OLD_SESSION_ID)).toBe(true)
    expect(harness.client.close).not.toHaveBeenCalledWith(OLD_SESSION_ID)
    expect(harness.sessions.get(OLD_SESSION_ID)?.pendingReload).toEqual({
      targetPath: harness.targetPath,
      operation: 'save',
      touchedEntries: ['xl/workbook.xml'],
      committedSha256: sha256(harness.candidateBytes),
    })

    const stillFailed = await saveWorkbookTransaction(harness.options)
    expect(stillFailed).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_RELOAD_FAILED', targetChanged: true },
    })
    expect(insertRowGenerations).toBe(1)
    expect(await readFile(harness.targetPath)).toEqual(harness.candidateBytes)

    const retried = await saveWorkbookTransaction(harness.options)

    expect(retried.status).toBe('success')
    expect(insertRowGenerations).toBe(1)
    expect(harness.openFinal).toHaveBeenCalledTimes(3)
    expect(harness.sessions.has(OLD_SESSION_ID)).toBe(false)
    expect(harness.sessions.has(FINAL_SESSION_ID)).toBe(true)
    expect(harness.client.close).toHaveBeenCalledWith(OLD_SESSION_ID)
  })

  it('keeps committed reload metadata stable when the target changes during failed final open', async () => {
    const harness = await transactionHarness()
    const latestBytes = Buffer.from('target changed while final open was failing')
    harness.openFinal.mockImplementationOnce(async () => {
      await writeFile(harness.targetPath, latestBytes)
      throw new Error('final open failed after target changed')
    })

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_RELOAD_FAILED', targetChanged: true },
    })
    expect(harness.sessions.get(OLD_SESSION_ID)?.sha256).toBe(sha256(harness.originalBytes))
    expect(harness.sessions.get(OLD_SESSION_ID)?.pendingReload?.targetPath).toBe(harness.targetPath)

    const retried = await saveWorkbookTransaction(harness.options)

    expect(retried).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_EXTERNAL_MODIFIED', stage: 'external-check', targetChanged: true },
    })
    expect(harness.openFinal).toHaveBeenCalledTimes(1)
    expect(harness.sessions.has(OLD_SESSION_ID)).toBe(true)
    expect(harness.sessions.has(FINAL_SESSION_ID)).toBe(false)
  })

  it('rejects a final session whose reported hash differs from the committed candidate', async () => {
    const harness = await transactionHarness()
    harness.openFinal
      .mockRejectedValueOnce(new Error('first final open failed'))
      .mockResolvedValueOnce({
        ...workbookFile(FINAL_SESSION_ID, harness.targetPath, harness.candidateBytes),
        sha256: 'f'.repeat(64),
      })

    await expect(saveWorkbookTransaction(harness.options)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_RELOAD_FAILED', targetChanged: true },
    })
    const retried = await saveWorkbookTransaction(harness.options)

    expect(retried).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_EXTERNAL_MODIFIED', stage: 'external-check', targetChanged: true },
    })
    expect(harness.sessions.has(OLD_SESSION_ID)).toBe(true)
    expect(harness.sessions.has(FINAL_SESSION_ID)).toBe(false)
  })

  it('establishes the final session before retiring the old session', async () => {
    const harness = await transactionHarness()

    const result = await saveWorkbookTransaction(harness.options)

    expect(result).toMatchObject({
      status: 'success',
      file: { sessionId: FINAL_SESSION_ID },
      touchedEntries: ['xl/workbook.xml'],
    })
    expect(harness.events).toEqual([
      'generate',
      'candidate-open',
      'candidate-close',
      'final-open',
      'old-close',
    ])
  })

  it('keeps disk saves transactional and Workbench saves in their private scratch target', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const standaloneSaveHandler = source.slice(
      source.indexOf('ipcMain.handle(IPC_CHANNELS.saveWorkbook'),
      source.indexOf('ipcMain.handle(IPC_CHANNELS.serializeWorkspaceWorkbook'),
    )

    expect(standaloneSaveHandler).toContain('saveWorkbookTransaction({')
    expect(standaloneSaveHandler).toContain('session.pendingReload === undefined')
    expect(standaloneSaveHandler).toContain('session.pendingReload?.targetPath ?? session.path')
    expect(standaloneSaveHandler).toContain('session.pendingReload?.operation ?? request.mode')
    expect(standaloneSaveHandler).toContain('generate: (tempPath, sourcePath) =>')
    expect(standaloneSaveHandler).toContain(
      'writeWorkbookTo(client, { ...session, path: sourcePath }, request, tempPath)',
    )
    expect(standaloneSaveHandler).not.toContain(
      'await writeWorkbookTo(client, session, request, targetPath)',
    )
    expect(source).toContain('async function serializeWorkbenchWorkbook(')
    expect(source).toContain('await writeWorkbookTo(client, session, request, targetPath)')
    expect(source).toContain('if (session.pendingReload !== undefined) return { ok: true }')
  })

  it.each([
    { status: 'canceled' as const },
    {
      status: 'failed' as const,
      error: {
        id: OLD_SESSION_ID,
        code: 'SAVE_RELOAD_FAILED' as const,
        severity: 'error' as const,
        module: 'sheets' as const,
        operation: 'save' as const,
        stage: 'reload' as const,
        message: 'Reload failed.',
        recoverable: true,
        actions: ['retry' as const],
        targetChanged: true,
        context: {},
      },
    },
  ])('runs only effects valid for a $status result', (result) => {
    const notifyOpened = vi.fn()
    const clearRecovery = vi.fn()

    applyWorkbookSaveCompletionEffects(result, {
      targetPath: 'target.xlsx',
      notifyOpened,
      clearRecovery,
      previousRecoveryPath: 'source.xlsx',
    })

    expect(notifyOpened).not.toHaveBeenCalled()
    if (result.status === 'failed') {
      expect(clearRecovery.mock.calls).toEqual([['target.xlsx'], ['source.xlsx']])
    } else {
      expect(clearRecovery).not.toHaveBeenCalled()
    }
  })

  it('runs notification and recovery cleanup only for a successful final session', () => {
    const notifyOpened = vi.fn()
    const clearRecovery = vi.fn()
    const result = {
      status: 'success' as const,
      file: workbookFile(FINAL_SESSION_ID, 'target.xlsx', Buffer.from('saved')),
      touchedEntries: ['xl/workbook.xml'],
      warnings: [],
    }

    applyWorkbookSaveCompletionEffects(result, {
      targetPath: 'target.xlsx',
      notifyOpened,
      clearRecovery,
      previousRecoveryPath: 'source.xlsx',
    })

    expect(notifyOpened).toHaveBeenCalledWith('target.xlsx')
    expect(clearRecovery.mock.calls).toEqual([['target.xlsx'], ['source.xlsx']])
  })

  async function transactionHarness(
    overrides: {
      generate?: WorkbookSaveTransactionOptions['generate']
      sourceSha256?: string
      replaceTarget?: WorkbookSaveTransactionOptions['replaceTarget']
      saveAs?: boolean
    } = {},
  ) {
    const path = await mkdtemp(join(tmpdir(), 'sheets-save-transaction-'))
    transactionDirectories.push(path)
    const sourcePath = join(path, 'source.xlsx')
    const targetPath = overrides.saveAs ? join(path, 'target.xlsx') : sourcePath
    const originalBytes = await buildEditFixture()
    const candidateBytes = await buildEditFixture()
    const targetOriginalBytes = Buffer.from('pre-existing save-as target')
    await writeFile(sourcePath, originalBytes)
    if (overrides.saveAs) await writeFile(targetPath, targetOriginalBytes)
    const events: string[] = []
    const session: WorkbookSessionInfo = {
      path: sourcePath,
      sha256: overrides.sourceSha256 ?? sha256(originalBytes),
      sheetNames: new Map([['sheet-1', 'Data']]),
    }
    const sessions = new Map([[OLD_SESSION_ID, session]])
    const client = {
      open: vi.fn<(path: string) => Promise<unknown>>(async () => {
        events.push('candidate-open')
        return sidecarWorkbook(TEMP_SESSION_ID)
      }),
      close: vi.fn(async (sessionId: string) => {
        events.push(sessionId === OLD_SESSION_ID ? 'old-close' : 'candidate-close')
      }),
    }
    const openFinal = vi.fn(async (_targetPath: string) => {
      events.push('final-open')
      const file = workbookFile(FINAL_SESSION_ID, targetPath, candidateBytes)
      sessions.set(FINAL_SESSION_ID, {
        path: targetPath,
        sha256: file.sha256,
        sheetNames: new Map([['sheet-1', 'Data']]),
      })
      return file
    })
    const generate =
      overrides.generate ??
      (async (tempPath: string) => {
        events.push('generate')
        await writeFile(tempPath, candidateBytes)
        return mutation()
      })
    const options: WorkbookSaveTransactionOptions = {
      client,
      sessions,
      sessionId: OLD_SESSION_ID,
      targetPath,
      operation: overrides.saveAs ? 'save-as' : 'save',
      generate,
      openFinal,
      ...(overrides.replaceTarget === undefined ? {} : { replaceTarget: overrides.replaceTarget }),
    }
    return {
      candidateBytes,
      client,
      events,
      openFinal,
      options,
      originalBytes,
      path,
      sourcePath,
      sessions,
      targetOriginalBytes,
      targetPath,
    }
  }
})

describe('saveWorkbookViaSidecar', () => {
  let directory: string
  let client: XlsxSidecarClient

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'xlsx-streaming-save-'))
    client = new XlsxSidecarClient(sidecarBinaryPath())
  })

  beforeEach(() => {
    vi.mocked(open).mockClear()
    vi.mocked(rename).mockClear()
  })

  afterAll(async () => {
    client.stop()
    await rm(directory, { recursive: true, force: true })
  })

  it('applies a non-idempotent row insertion once while pending reload retries only reopen', async () => {
    const targetPath = join(directory, 'pending-reload-insert-row.xlsx')
    const sourceBytes = await buildEditFixture()
    await writeFile(targetPath, sourceBytes)
    const sessions = new Map<string, WorkbookSessionInfo>([
      [
        OLD_SESSION_ID,
        {
          path: targetPath,
          sha256: sha256(sourceBytes),
          sheetNames: new Map([['sheet-1', 'Data']]),
        },
      ],
    ])
    let generationCount = 0
    const openFinal = vi
      .fn<(path: string) => Promise<WorkbookFile>>()
      .mockRejectedValueOnce(new Error('reload attempt one failed'))
      .mockRejectedValueOnce(new Error('reload attempt two failed'))
      .mockImplementationOnce(async () =>
        workbookFile(FINAL_SESSION_ID, targetPath, await readFile(targetPath)),
      )
    const options: WorkbookSaveTransactionOptions = {
      client,
      sessions,
      sessionId: OLD_SESSION_ID,
      targetPath,
      operation: 'save',
      generate: async (tempPath, verifiedSourcePath) => {
        generationCount += 1
        return saveWorkbookViaSidecar({
          client,
          sourcePath: verifiedSourcePath,
          targetPath: tempPath,
          edits: [],
          structuralOps: [
            {
              sheetName: 'Data',
              ops: [{ kind: 'insert-rows', index: 1, count: 1 }],
            },
          ],
        })
      },
      openFinal,
    }

    await expect(saveWorkbookTransaction(options)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_RELOAD_FAILED', targetChanged: true },
    })
    const committedBytes = await readFile(targetPath)
    const committedZip = await JSZip.loadAsync(committedBytes)
    const committedSheet = await committedZip.file('xl/worksheets/sheet1.xml')?.async('text')
    expect(committedSheet).toContain('<row r="4"><c r="B4"')
    expect(committedSheet).not.toContain('<row r="5"><c r="B5"')

    await expect(saveWorkbookTransaction(options)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_RELOAD_FAILED', targetChanged: true },
    })
    await expect(saveWorkbookTransaction(options)).resolves.toMatchObject({ status: 'success' })

    expect(generationCount).toBe(1)
    expect(openFinal).toHaveBeenCalledTimes(3)
    expect(await readFile(targetPath)).toEqual(committedBytes)
  })

  it('saves a cell edit while raw-copying every untouched entry byte-for-byte', async () => {
    const sourcePath = join(directory, 'source.xlsx')
    const targetPath = join(directory, 'saved.xlsx')
    const sourceBuffer = await buildEditFixture()
    await writeFile(sourcePath, sourceBuffer)

    const result = await saveWorkbookViaSidecar({
      client,
      sourcePath,
      targetPath,
      edits: [
        {
          sheetName: 'Data',
          row: 0,
          column: 0,
          writeValue: true,
          cell: { value: 'World' },
        },
      ],
    })

    expect(result.touchedEntries).toEqual(['xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
    expect(result.removedEntries).toEqual([])
    expect(result.addedEntries).toEqual([])

    const sourceZip = await JSZip.loadAsync(sourceBuffer)
    const savedZip = await JSZip.loadAsync(await readFile(targetPath))
    const sourceManifest = manifestByName(await client.archiveManifest(sourcePath))
    const savedManifest = manifestByName(await client.archiveManifest(targetPath))
    expect(Object.keys(savedZip.files).sort()).toEqual(Object.keys(sourceZip.files).sort())

    const savedSheet = await savedZip.file('xl/worksheets/sheet1.xml')?.async('text')
    expect(savedSheet).toContain('<is><t xml:space="preserve">World</t></is>')
    const savedWorkbook = await savedZip.file('xl/workbook.xml')?.async('text')
    expect(savedWorkbook).toContain('fullCalcOnLoad="1"')

    for (const path of Object.keys(sourceZip.files)) {
      if (sourceZip.files[path]?.dir) continue
      if (path === 'xl/worksheets/sheet1.xml' || path === 'xl/workbook.xml') continue
      const [sourceBytes, savedBytes] = await Promise.all([
        sourceZip.file(path)?.async('nodebuffer'),
        savedZip.file(path)?.async('nodebuffer'),
      ])
      expect(savedBytes?.equals(sourceBytes ?? Buffer.of())).toBe(true)
      expect(savedManifest.get(path)).toEqual(sourceManifest.get(path))
    }
  })

  it('reopens its own output: a second edit chains on the saved file', async () => {
    const firstPath = join(directory, 'chain-1.xlsx')
    const secondPath = join(directory, 'chain-2.xlsx')
    await writeFile(firstPath, await buildEditFixture())

    await saveWorkbookViaSidecar({
      client,
      sourcePath: firstPath,
      targetPath: secondPath,
      edits: [{ sheetName: 'Data', row: 4, column: 0, writeValue: true, cell: { value: 41 } }],
    })
    await saveWorkbookViaSidecar({
      client,
      sourcePath: secondPath,
      targetPath: secondPath,
      edits: [{ sheetName: 'Data', row: 5, column: 0, writeValue: true, cell: { value: 42 } }],
    })

    const savedZip = await JSZip.loadAsync(await readFile(secondPath))
    const sheet = await savedZip.file('xl/worksheets/sheet1.xml')?.async('text')
    expect(sheet).toContain('<c r="A5"><v>41</v></c>')
    expect(sheet).toContain('<c r="A6"><v>42</v></c>')
  })

  it('flushes sidecar output before atomically replacing an existing target', async () => {
    const sourcePath = join(directory, 'replacement-source.xlsx')
    const targetPath = join(directory, 'replacement-target.xlsx')
    await writeFile(sourcePath, await buildEditFixture())
    await writeFile(targetPath, 'original target')

    await saveWorkbookViaSidecar({
      client,
      sourcePath,
      targetPath,
      edits: [{ sheetName: 'Data', row: 0, column: 0, writeValue: true, cell: { value: 'Saved' } }],
    })

    const saved = await readFile(targetPath)
    const savedZip = await JSZip.loadAsync(saved)
    const savedSheet = await savedZip.file('xl/worksheets/sheet1.xml')?.async('text')
    expect(savedSheet).toContain('<is><t xml:space="preserve">Saved</t></is>')
  })

  it('keeps the original target and removes the temporary file when sync fails', async () => {
    const sourcePath = join(directory, 'sync-failure-source.xlsx')
    const targetPath = join(directory, 'sync-failure-target.xlsx')
    const originalTarget = Buffer.from('original target')
    await writeFile(sourcePath, await buildEditFixture())
    await writeFile(targetPath, originalTarget)

    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const syncError = Object.assign(new Error('forced temp-file sync failure'), {
      code: 'EIO',
      syscall: 'fsync',
    })
    const failingSync = vi.fn().mockRejectedValue(syncError)
    let temporaryPath: string | undefined
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await actualFs.open(...args)
      temporaryPath = args[0].toString()
      Object.defineProperty(handle, 'sync', { configurable: true, value: failingSync })
      return handle
    })

    await expect(
      saveWorkbookViaSidecar({
        client,
        sourcePath,
        targetPath,
        edits: [
          { sheetName: 'Data', row: 0, column: 0, writeValue: true, cell: { value: 'Unsaved' } },
        ],
      }),
    ).rejects.toBe(syncError)

    expect(failingSync).toHaveBeenCalledOnce()
    expect(rename).not.toHaveBeenCalled()
    expect(await readFile(targetPath)).toEqual(originalTarget)
    expect(temporaryPath).toBeDefined()
    await expect(readFile(temporaryPath!)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('assertManifestPreserved', () => {
  const entry = (name: string, crc32 = 1, size = 10): ArchiveEntry => ({
    name,
    crc32,
    compressedSize: size,
    uncompressedSize: size,
  })
  const plan = (
    replaced: string[] = [],
    added: string[] = [],
    removedEntries: string[] = [],
  ): Parameters<typeof assertManifestPreserved>[0] => ({
    replaced: new Map(replaced.map((name) => [name, ''])),
    added: new Map(added.map((name) => [name, ''])),
    removedEntries,
  })

  it('accepts identical untouched entries and declared changes', () => {
    expect(() =>
      assertManifestPreserved(
        plan(['b.xml'], ['c.xml'], ['d.xml']),
        [entry('a.xml'), entry('b.xml'), entry('d.xml')],
        [entry('a.xml'), entry('b.xml', 99, 12), entry('c.xml', 7)],
      ),
    ).not.toThrow()
  })

  it('rejects an undeclared content change', () => {
    expect(() => assertManifestPreserved(plan(), [entry('a.xml', 1)], [entry('a.xml', 2)])).toThrow(
      'unexpectedly modify a.xml',
    )
  })

  it('rejects dropped, surviving-despite-removal, and surprise entries', () => {
    expect(() => assertManifestPreserved(plan(), [entry('a.xml')], [])).toThrow('drop a.xml')
    expect(() =>
      assertManifestPreserved(plan([], [], ['a.xml']), [entry('a.xml')], [entry('a.xml')]),
    ).toThrow('should have removed a.xml')
    expect(() =>
      assertManifestPreserved(plan(), [entry('a.xml')], [entry('a.xml'), entry('extra.xml')]),
    ).toThrow('unexpectedly create extra.xml')
  })

  it('rejects a missing declared addition', () => {
    expect(() =>
      assertManifestPreserved(plan([], ['new.xml']), [entry('a.xml')], [entry('a.xml')]),
    ).toThrow('should have created new.xml')
  })
})

function sidecarBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar'
  return fileURLToPath(new URL(`../../../../../target/release/${executable}`, import.meta.url))
}

const OLD_SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TEMP_SESSION_ID = '22222222-2222-4222-8222-222222222222'
const FINAL_SESSION_ID = '33333333-3333-4333-8333-333333333333'

function mutation() {
  return {
    touchedEntries: ['xl/workbook.xml'],
    removedEntries: [],
    addedEntries: [],
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sidecarWorkbook(sessionId: string) {
  const {
    path: _path,
    sha256: _sha256,
    readOnly: _readOnly,
    ...sidecar
  } = workbookFile(sessionId, 'candidate.xlsx', Buffer.alloc(0))
  return sidecar
}

function workbookFile(sessionId: string, path: string, bytes: Uint8Array): WorkbookFile {
  return {
    sessionId,
    name: 'target.xlsx',
    path,
    sha256: sha256(bytes),
    entryCount: 3,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Data',
        rowCount: 10,
        columnCount: 5,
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

function manifestByName(value: unknown): Map<string, ArchiveEntry> {
  const entries = (value as { entries: ArchiveEntry[] }).entries
  return new Map(entries.map((entry) => [entry.name, entry]))
}
