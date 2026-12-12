import { createHash } from 'node:crypto'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { XlsxSidecarClient } from '../src/main/xlsx-sidecar-client'
import {
  openWorkbookBytesSession,
  openWorkbookSession,
  type WorkbookSessionInfo,
} from '../src/main/workbook-session-open'
import { workbookRangeResultSchema } from '../src/shared/desktop-api'
import { buildCompatibilityFixture } from './fixture-builder'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const directories: string[] = []

beforeEach(() => {
  vi.mocked(readFile).mockClear()
})

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('production workbook session open', () => {
  it('keeps main window/view construction lazy and routes main through the validated helper', async () => {
    const mainSource = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const surfaceCreation = mainSource.slice(
      mainSource.indexOf('export async function createSheetsWindow'),
      mainSource.indexOf('// ---- Chat attachments:'),
    )
    expect(surfaceCreation).not.toContain('client.start()')
    expect(mainSource).not.toContain('client.open(')
    expect(mainSource).toContain('openWorkbookSession(')
  })

  it('preserves both the primary operation error and uncommitted-session cleanup error', async () => {
    const mainSource = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )

    expect(mainSource).not.toContain('await client.close(sessionId).catch(() => undefined)')
    expect(
      mainSource.match(/throw new AggregateError\(\s*\[primaryError, cleanupError\]/gs),
    ).toHaveLength(3)
    expect(mainSource.match(/throw primaryError/g)).toHaveLength(3)
  })

  it('treats only missing recovery and local-image files as expected absence', async () => {
    const mainSource = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const recoveryCleanup = mainSource.slice(
      mainSource.indexOf('function clearWorkbookRecovery'),
      mainSource.indexOf('/** Recovery copy newer'),
    )
    const localImage = mainSource.slice(
      mainSource.indexOf('ipcMain.handle(IPC_CHANNELS.readLocalImage'),
      mainSource.indexOf('ipcMain.handle(IPC_CHANNELS.readPivotDefinition'),
    )

    expect(recoveryCleanup).toMatch(/\.code === 'ENOENT'/)
    expect(recoveryCleanup).toContain('throw error')
    expect(localImage).toMatch(/\.code === 'ENOENT'/)
    expect(localImage).toContain('throw error')
  })

  it('delegates capture completion and publishes recovery failures through explicit outcomes', async () => {
    const mainSource = await readFile(
      fileURLToPath(new URL('../src/main/sheets-main.ts', import.meta.url)),
      'utf8',
    )
    const capture = mainSource.slice(
      mainSource.indexOf("if (url.pathname !== '/capture'"),
      mainSource.indexOf('server.listen(Number(debugPort) + 1'),
    )
    const recovery = mainSource.slice(
      mainSource.indexOf('ipcMain.handle(IPC_CHANNELS.writeWorkbookRecovery'),
      mainSource.indexOf('ipcMain.handle(IPC_CHANNELS.closeWorkbook'),
    )

    expect(capture).toContain('void respondWithCapture(webContents, response)')
    expect(recovery).toContain('{ ok: false as const, error }')
    expect(recovery).toContain('return { ok: false }')
    expect(recovery).toContain(
      "console.warn('[sheets] recovery copy failed:', recoveryAttempt.error)",
    )
  })

  it('does not start or open the sidecar for an invalid package', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'invalid.xlsx')
    await writeFile(sourcePath, 'not an XLSX package')
    const client = { start: vi.fn(), open: vi.fn() }

    await expect(openWorkbookSession(client, sourcePath, new Map())).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
    })
    expect(client.start).not.toHaveBeenCalled()
    expect(client.open).not.toHaveBeenCalled()
  })

  it('hashes, validates, and opens the same single source read, then removes its snapshot', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'source.xlsx')
    const original = await buildCompatibilityFixture()
    const replacement = Buffer.from('replacement after validation')
    await writeFile(sourcePath, original)
    let snapshotPath = ''
    let sidecarBytes = Buffer.alloc(0)
    let snapshotMode: number | undefined
    let snapshotDirectoryMode: number | undefined
    const client = {
      open: vi.fn(async (path: string) => {
        snapshotPath = path
        if (process.platform !== 'win32') {
          snapshotMode = (await stat(path)).mode & 0o777
          snapshotDirectoryMode = (await stat(dirname(path))).mode & 0o777
        }
        await writeFile(sourcePath, replacement)
        sidecarBytes = await readFile(path)
        return minimalOpenResult()
      }),
    }
    const sessions = new Map<string, WorkbookSessionInfo>()

    const opened = await openWorkbookSession(client, sourcePath, sessions)

    expect(sidecarBytes).toEqual(original)
    expect(opened).toMatchObject({
      name: 'source.xlsx',
      path: sourcePath,
      sha256: createHash('sha256').update(original).digest('hex'),
    })
    expect(sessions.get(opened.sessionId)).toMatchObject({
      path: sourcePath,
      sha256: opened.sha256,
    })
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === sourcePath)).toHaveLength(1)
    if (process.platform !== 'win32') {
      expect(snapshotMode).toBe(0o600)
      expect(snapshotDirectoryMode).toBe(0o700)
    }
    await expect(access(snapshotPath)).rejects.toThrow()
    await expect(access(dirname(snapshotPath))).rejects.toThrow()
  })

  it('opens an embedded canonical workbook from bytes without reading a renderer path', async () => {
    const original = await buildCompatibilityFixture()
    let sidecarBytes = Buffer.alloc(0)
    const client = {
      open: vi.fn(async (path: string) => {
        sidecarBytes = await readFile(path)
        return minimalOpenResult()
      }),
    }
    const sessions = new Map<string, WorkbookSessionInfo>()

    const opened = await openWorkbookBytesSession(client, original, 'embedded.xlsx', sessions)

    expect(sidecarBytes).toEqual(original)
    expect(opened).toMatchObject({
      name: 'embedded.xlsx',
      sha256: createHash('sha256').update(original).digest('hex'),
    })
    expect(opened.path).toBeUndefined()
    expect(sessions.get(opened.sessionId)?.path).toBe('cata-office:embedded/embedded.xlsx')
  })

  it('reports the native session as transient before returning it to the caller', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'transient.xlsx')
    await writeFile(sourcePath, await buildCompatibilityFixture())
    const client = { open: vi.fn(async () => minimalOpenResult()) }
    const sessions = new Map<string, WorkbookSessionInfo>()
    const opened: string[] = []

    const file = await openWorkbookSession(client, sourcePath, sessions, undefined, undefined, {
      onOpened: (sessionId: string, session: WorkbookSessionInfo) => {
        expect(sessions.has(sessionId)).toBe(false)
        expect(session.path).toBe(sourcePath)
        opened.push(sessionId)
      },
    })

    expect(opened).toEqual([file.sessionId])
    expect(sessions.has(file.sessionId)).toBe(true)
  })

  it('removes the private snapshot when sidecar open fails', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'open-fails.xlsx')
    await writeFile(sourcePath, await buildCompatibilityFixture())
    let snapshotPath = ''
    const client = {
      open: vi.fn(async (path: string) => {
        snapshotPath = path
        throw new Error('sidecar open failed')
      }),
    }

    await expect(openWorkbookSession(client, sourcePath, new Map())).rejects.toThrow(
      'sidecar open failed',
    )
    await expect(access(snapshotPath)).rejects.toThrow()
    await expect(access(dirname(snapshotPath))).rejects.toThrow()
  })

  it('closes a sidecar session whose final-open payload fails schema validation', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'invalid-open-result.xlsx')
    await writeFile(sourcePath, await buildCompatibilityFixture())
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const client = {
      open: vi.fn(async () => ({ sessionId, invalid: true })),
      close: vi.fn(async () => undefined),
    }

    await expect(openWorkbookSession(client, sourcePath, new Map())).rejects.toThrow()

    expect(client.close).toHaveBeenCalledWith(sessionId)
  })

  it('keeps native lazy reads working after the JavaScript snapshot is cleaned', async () => {
    const sourceDirectory = await temporaryDirectory()
    const sourcePath = join(sourceDirectory, 'lazy.xlsx')
    await writeFile(sourcePath, await buildCompatibilityFixture())
    const client = new XlsxSidecarClient(sidecarBinaryPath())
    const sessions = new Map<string, WorkbookSessionInfo>()
    let sessionId: string | null = null
    let nativeCachePath: string | null = null
    try {
      const opened = await openWorkbookSession(client, sourcePath, sessions)
      sessionId = opened.sessionId
      nativeCachePath = join(tmpdir(), `genspark-ai-excel-${sessionId}`)
      await expect(access(nativeCachePath)).resolves.toBeUndefined()
      await writeFile(sourcePath, 'source replaced after open')

      const range = workbookRangeResultSchema.parse(
        await client.readRange({
          sessionId,
          sheetId: 'sheet-1',
          range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 1 },
        }),
      )
      expect(range.cells).toEqual([
        { row: 0, column: 0, value: 'Old' },
        { row: 0, column: 1, value: 10 },
      ])
    } finally {
      if (sessionId) await client.close(sessionId)
      client.stop()
      if (nativeCachePath) await expect(access(nativeCachePath)).rejects.toThrow()
    }
  })
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sheets-open-test-'))
  directories.push(directory)
  return directory
}

function minimalOpenResult() {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    name: 'private-snapshot.xlsx',
    entryCount: 3,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 1,
        columnCount: 1,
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
      },
    ],
    styles: [],
    dxfStyles: [],
    visuals: [],
    definedNames: [],
  }
}

function sidecarBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar'
  return fileURLToPath(new URL(`../../../../../target/release/${executable}`, import.meta.url))
}
