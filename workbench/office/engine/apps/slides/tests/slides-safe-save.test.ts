import { validatedReplace, type ValidatedReplaceOptions } from '@genoffice/electron-utils'
import { addElement, openPptx, savePptxToFile, type OpenedPptx } from '@genoffice/pptx-engine'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { validatePptxPackage } from '../src/main/pptx-package-validation'
import {
  createSlidesSaveHandlers,
  type SlidesSaveHandlerDependencies,
  type SlidesSaveSession,
} from '../src/main/slides-save-handlers'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = () =>
  new Uint8Array(
    readFileSync(
      join(
        here,
        '..',
        '..',
        '..',
        'packages',
        'pptx-engine',
        'tests',
        'fixtures',
        '01_standard_business.pptx',
      ),
    ),
  )
const temporaryDirectories: string[] = []

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

type SafeSaveSession = SlidesSaveSession

async function createHarness(
  options: {
    blank?: boolean
    generatePptx?: (session: SafeSaveSession, tempPath: string) => Promise<void>
    replaceTarget?: (
      replaceOptions: ValidatedReplaceOptions<void>,
    ) => ReturnType<typeof validatedReplace<void>>
    openCandidate?: (bytes: Uint8Array) => Promise<OpenedPptx>
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'slides-safe-save-'))
  temporaryDirectories.push(directory)
  const targetPath = join(directory, 'deck.pptx')
  const sourceBytes = fixture()
  if (!options.blank) await writeFile(targetPath, sourceBytes)

  const opened = await openPptx(sourceBytes)
  const editedSlide = opened.deck.slides[0]!
  addElement(editedSlide, {
    kind: 'textbox',
    offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
    paragraphs: [{ runs: [{ text: 'safe save dirty edit' }] }],
  })
  const undoStack = [{ id: 'undo-before-save' }]
  const redoStack = [{ id: 'redo-before-save' }]
  const session: SafeSaveSession = {
    path: options.blank ? '' : targetPath,
    opened,
    fitWidthPx: 1280,
    metaDirty: true,
    undoStack,
    redoStack,
    ...(options.blank ? {} : { sourceSha256: sha256(sourceBytes) }),
  }
  let recoveryPresent = true
  const openCandidate = options.openCandidate ?? openPptx

  const dependencies: SlidesSaveHandlerDependencies = {
    getSession: () => session,
    createUntitledTarget: () => targetPath,
    chooseSaveAsTarget: async () => ({ canceled: false, filePath: targetPath }),
    replaceTarget: options.replaceTarget ?? ((replaceOptions) => validatedReplace(replaceOptions)),
    generatePptx:
      options.generatePptx ??
      ((saveSession: SafeSaveSession, tempPath: string) =>
        savePptxToFile(saveSession.opened, tempPath)),
    readBytes: async (filePath: string) => new Uint8Array(await readFile(filePath)),
    validatePackage: validatePptxPackage,
    openPptx: openCandidate,
    buildSlides: () => [],
    nonCriticalEffects: [
      () => {
        recoveryPresent = false
      },
    ],
    publishDiagnostic: vi.fn(),
    reportNonCriticalError: vi.fn(),
  }

  return {
    directory,
    targetPath,
    sourceBytes,
    session,
    editedSlide,
    undoStack,
    redoStack,
    dependencies,
    handlers: createSlidesSaveHandlers(dependencies),
    recoveryPresent: () => recoveryPresent,
  }
}

function expectRetryableFailure(
  harness: Awaited<ReturnType<typeof createHarness>>,
  openedBefore: OpenedPptx,
): void {
  expect(harness.session.opened).toBe(openedBefore)
  expect(harness.editedSlide.structureDirty).toBe(true)
  expect(harness.session.metaDirty).toBe(true)
  expect(harness.session.undoStack).toBe(harness.undoStack)
  expect(harness.session.redoStack).toBe(harness.redoStack)
  expect(harness.recoveryPresent()).toBe(true)
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('production Slides validated save', () => {
  it('keeps the original target byte-identical when temp generation fails', async () => {
    const harness = await createHarness({
      generatePptx: async (_session, tempPath) => {
        await writeFile(tempPath, 'partial candidate')
        throw new Error('candidate generation failed')
      },
    })
    const openedBefore = harness.session.opened

    const result = await harness.handlers.save(42)

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_TEMP_WRITE_FAILED',
        stage: 'write-temp',
        targetChanged: false,
      })
    }
    expect(new Uint8Array(await readFile(harness.targetPath))).toEqual(harness.sourceBytes)
    expectRetryableFailure(harness, openedBefore)
  })

  it('maps an encrypted-looking temp candidate to SAVE_VERIFY_FAILED without misreporting the user source', async () => {
    const harness = await createHarness({
      generatePptx: async (_session, tempPath) => {
        await writeFile(
          tempPath,
          Buffer.concat([
            Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
            Buffer.from('EncryptionInfo', 'utf16le'),
            Buffer.from('EncryptedPackage', 'utf16le'),
          ]),
        )
      },
    })
    const openedBefore = harness.session.opened

    const result = await harness.handlers.save(42)

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_VERIFY_FAILED',
        stage: 'verify',
        targetChanged: false,
        context: {
          fileName: 'deck.pptx',
          causeCode: 'PACKAGE_ENCRYPTED',
        },
      })
      expect(result.error.code).not.toBe('PACKAGE_ENCRYPTED')
      expect(result.error.context).not.toHaveProperty('osCode')
    }
    expect(new Uint8Array(await readFile(harness.targetPath))).toEqual(harness.sourceBytes)
    expectRetryableFailure(harness, openedBefore)
  })

  it('preserves an externally modified source when the tracked source hash conflicts', async () => {
    const harness = await createHarness()
    const openedBefore = harness.session.opened
    const externalBytes = Buffer.from('external owner version')
    await writeFile(harness.targetPath, externalBytes)

    const result = await harness.handlers.save(42)

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_EXTERNAL_MODIFIED',
        stage: 'external-check',
        targetChanged: false,
      })
    }
    expect(await readFile(harness.targetPath)).toEqual(externalBytes)
    expectRetryableFailure(harness, openedBefore)
  })

  it('overwrites an external change only when explicitly requested and still passes source identity', async () => {
    let replaceOptions: Parameters<typeof validatedReplace>[0] | undefined
    const harness = await createHarness({
      replaceTarget: (options) => {
        replaceOptions = options
        return validatedReplace(options)
      },
    })
    await writeFile(harness.targetPath, 'external owner version')

    const result = await harness.handlers.save(42, { overwriteExternal: true })

    expect(result.status).toBe('success')
    expect(replaceOptions).toMatchObject({
      expectedSourceSha256: sha256(harness.sourceBytes),
      overwriteExternal: true,
    })
    expect(new Uint8Array(await readFile(harness.targetPath))).not.toEqual(harness.sourceBytes)
    expect(harness.session.sourceSha256).toBe(
      sha256(new Uint8Array(await readFile(harness.targetPath))),
    )
  })

  it('keeps the original target and dirty session when validated replacement fails', async () => {
    const rename = vi.fn(async () => {
      throw Object.assign(new Error('replace denied'), { code: 'EPERM' })
    })
    const harness = await createHarness({
      replaceTarget: (replaceOptions) =>
        validatedReplace(replaceOptions, { rename, delay: async () => undefined }),
    })
    const openedBefore = harness.session.opened

    const result = await harness.handlers.save(42)

    expect(rename).toHaveBeenCalledTimes(5)
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_REPLACE_FAILED',
        stage: 'replace-target',
        targetChanged: false,
        context: { osCode: 'EPERM' },
      })
    }
    expect(new Uint8Array(await readFile(harness.targetPath))).toEqual(harness.sourceBytes)
    expectRetryableFailure(harness, openedBefore)
  })

  it('reports targetChanged and keeps the edited model retryable when post-replace reopen fails', async () => {
    let openCalls = 0
    const harness = await createHarness({
      openCandidate: async (bytes) => {
        openCalls += 1
        if (openCalls === 2) throw new Error('post-replace reopen failed')
        return openPptx(bytes)
      },
    })
    const openedBefore = harness.session.opened

    const failed = await harness.handlers.save(42)

    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.error).toMatchObject({
        code: 'SAVE_RELOAD_FAILED',
        stage: 'reload',
        targetChanged: true,
      })
    }
    expect(new Uint8Array(await readFile(harness.targetPath))).not.toEqual(harness.sourceBytes)
    expectRetryableFailure(harness, openedBefore)
    expect(harness.session.sourceSha256).toBe(
      sha256(new Uint8Array(await readFile(harness.targetPath))),
    )

    const retried = await harness.handlers.save(42)
    expect(retried.status).toBe('success')
  })

  it('atomically installs the reopened deck, clears history and advances the source hash on success', async () => {
    const harness = await createHarness()
    const openedBefore = harness.session.opened

    const result = await harness.handlers.save(42)

    expect(result.status).toBe('success')
    expect(harness.session.opened).not.toBe(openedBefore)
    expect(harness.session.opened.deck.slides[0]!.structureDirty).toBeUndefined()
    expect(harness.session.undoStack).toEqual([])
    expect(harness.session.redoStack).toEqual([])
    expect(harness.session.metaDirty).toBe(false)
    expect(harness.session.sourceSha256).toBe(
      sha256(new Uint8Array(await readFile(harness.targetPath))),
    )
    expect(harness.recoveryPresent()).toBe(false)
  })

  it('leaves a blank session source hash undefined until its first validated write succeeds', async () => {
    const harness = await createHarness({ blank: true })
    expect(harness.session.sourceSha256).toBeUndefined()

    const result = await harness.handlers.save(42)

    expect(result.status).toBe('success')
    expect(harness.session.path).toBe(harness.targetPath)
    expect(harness.session.sourceSha256).toBe(
      sha256(new Uint8Array(await readFile(harness.targetPath))),
    )
  })
})
