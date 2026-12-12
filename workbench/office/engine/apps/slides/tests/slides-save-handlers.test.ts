import { success, type OfficeDiagnostic } from '@genoffice/office-runtime'
import { addElement, openPptx, savePptx, type Fill } from '@genoffice/pptx-engine'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  createSlidesSaveHandlers,
  type SlidesSaveHandlerDependencies,
  type SlidesSaveSession,
} from '../src/main/slides-save-handlers'

const here = dirname(fileURLToPath(import.meta.url))
const pptxFixture = (name: string) =>
  readFileSync(join(here, '..', '..', '..', 'packages', 'pptx-engine', 'tests', 'fixtures', name))

function createHarness(overrides: Partial<SlidesSaveHandlerDependencies> = {}) {
  const session: SlidesSaveSession = {
    path: '/decks/current.pptx',
    opened: {} as SlidesSaveSession['opened'],
    fitWidthPx: 1280,
    undoStack: [],
    redoStack: [],
    metaDirty: true,
  }
  const reportNonCriticalError = vi.fn()
  const dependencies: SlidesSaveHandlerDependencies = {
    getSession: vi.fn(() => session),
    createUntitledTarget: vi.fn(async () => '/decks/untitled.pptx'),
    chooseSaveAsTarget: vi.fn(async () => ({ canceled: false, filePath: '/decks/copy.pptx' })),
    replaceTarget: vi.fn(async (options) =>
      success({ filePath: options.targetPath, targetChanged: true, generated: undefined }),
    ),
    generatePptx: vi.fn(async () => undefined),
    readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    validatePackage: vi.fn(async () => success(undefined)),
    openPptx: vi.fn(async () => session.opened),
    buildSlides: vi.fn(() => []),
    nonCriticalEffects: [],
    publishDiagnostic: vi.fn(() => undefined),
    reportNonCriticalError,
    ...overrides,
  }

  return {
    session,
    dependencies,
    handlers: createSlidesSaveHandlers(dependencies),
    reportNonCriticalError,
  }
}

function expectFailed(
  result: Awaited<ReturnType<ReturnType<typeof createSlidesSaveHandlers>['save']>>,
  code: 'SAVE_SERIALIZE_FAILED' | 'SAVE_RELOAD_FAILED',
  targetChanged: boolean,
): void {
  expect(result.status).toBe('failed')
  if (result.status !== 'failed') return
  expect(result.error).toMatchObject({ code, targetChanged })
}

describe('production Slides save handlers', () => {
  it('passes the tracked source hash and explicit default overwrite policy to current-path saves', async () => {
    const { handlers, session, dependencies } = createHarness()
    session.sourceSha256 = 'tracked-source-sha256'

    await handlers.save(42)

    expect(dependencies.replaceTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSourceSha256: 'tracked-source-sha256',
        overwriteExternal: false,
      }),
    )
  })

  it('passes explicit overwrite intent together with the tracked source hash', async () => {
    const { handlers, session, dependencies } = createHarness()
    session.sourceSha256 = 'tracked-source-sha256'

    await handlers.save(42, { overwriteExternal: true })

    expect(dependencies.replaceTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSourceSha256: 'tracked-source-sha256',
        overwriteExternal: true,
      }),
    )
  })

  it('does not apply the old source hash or overwrite intent to Save As', async () => {
    const { handlers, session, dependencies } = createHarness()
    session.sourceSha256 = 'tracked-source-sha256'

    await handlers.saveAs(42, 'deck.pptx')

    const options = vi.mocked(dependencies.replaceTarget).mock.calls[0]![0]
    expect(options).not.toHaveProperty('expectedSourceSha256')
    expect(options.overwriteExternal).toBe(false)
  })

  it('rejects malformed save options before invoking the replace boundary', async () => {
    const { handlers, dependencies } = createHarness()

    const result = await handlers.save(42, { overwriteExternal: 'yes' } as never)

    expect(result).toMatchObject({
      status: 'failed',
      error: {
        code: 'IPC_VALIDATION_FAILED',
        stage: 'route',
        targetChanged: false,
      },
    })
    expect(dependencies.replaceTarget).not.toHaveBeenCalled()
  })

  it.each([
    ['inherited overwrite', () => Object.create({ overwriteExternal: true }) as object],
    [
      'non-enumerable overwrite',
      () => {
        const options = {}
        Object.defineProperty(options, 'overwriteExternal', {
          enumerable: false,
          value: true,
        })
        return options
      },
    ],
    ['Date instance', () => new Date(0)],
    [
      'class instance',
      () => {
        class Options {
          overwriteExternal = true
        }
        return new Options()
      },
    ],
    ['symbol key', () => ({ [Symbol('overwriteExternal')]: true })],
    [
      'throwing ownKeys proxy',
      () =>
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('ownKeys trap escaped')
            },
          },
        ),
    ],
  ])('contains malformed %s as IPC_VALIDATION_FAILED without replacing', async (_, make) => {
    const { handlers, dependencies } = createHarness()

    const result = await handlers.save(42, make())

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'IPC_VALIDATION_FAILED', stage: 'route', targetChanged: false },
    })
    expect(dependencies.replaceTarget).not.toHaveBeenCalled()
  })

  it('allows a null-prototype record with one own enumerable boolean', async () => {
    const { handlers, dependencies } = createHarness()
    const options = Object.assign(Object.create(null) as object, { overwriteExternal: true })

    await handlers.save(42, options)

    expect(dependencies.replaceTarget).toHaveBeenCalledWith(
      expect.objectContaining({ overwriteExternal: true }),
    )
  })

  it.each(['save', 'save-as'] as const)(
    'resolves a missing %s session as SESSION_STALE',
    async (operation) => {
      const { handlers } = createHarness({ getSession: vi.fn(() => undefined) })

      const result =
        operation === 'save' ? await handlers.save(42) : await handlers.saveAs(42, 'deck.pptx')

      expect(result.status).toBe('failed')
      if (result.status === 'failed') expect(result.error.code).toBe('SESSION_STALE')
      expect(result).not.toHaveProperty('ok')
    },
  )

  it('resolves a rejected Save As dialog as a structured pre-write failure', async () => {
    const { handlers } = createHarness({
      chooseSaveAsTarget: vi.fn(async () => {
        throw new Error('dialog unavailable')
      }),
    })

    const result = await handlers.saveAs(42, 'deck.pptx')

    expectFailed(result, 'SAVE_SERIALIZE_FAILED', false)
  })

  it('resolves rejected untitled-path creation without changing the session path', async () => {
    const { handlers, session } = createHarness({
      createUntitledTarget: vi.fn(async () => {
        throw new Error('draft directory unavailable')
      }),
    })
    session.path = ''

    const result = await handlers.save(42)

    expectFailed(result, 'SAVE_SERIALIZE_FAILED', false)
    expect(session.path).toBe('')
    expect(session.metaDirty).toBe(true)
  })

  it('returns canceled when the Save As dialog is canceled', async () => {
    const { handlers } = createHarness({
      chooseSaveAsTarget: vi.fn(async () => ({ canceled: true })),
    })

    await expect(handlers.saveAs(42, 'deck.pptx')).resolves.toEqual({ status: 'canceled' })
  })

  it.each(['save', 'save-as'] as const)(
    'maps a thrown %s replace dependency failure before target mutation to serialization failure',
    async (operation) => {
      const { handlers, session } = createHarness({
        replaceTarget: vi.fn(async () => {
          throw new Error('write failed')
        }),
      })

      const result =
        operation === 'save' ? await handlers.save(42) : await handlers.saveAs(42, 'deck.pptx')

      expectFailed(result, 'SAVE_SERIALIZE_FAILED', false)
      expect(session.metaDirty).toBe(true)
      expect(session.path).toBe('/decks/current.pptx')
    },
  )

  it.each([
    ['save', 'build'] as const,
    ['save', 'open'] as const,
    ['save-as', 'build'] as const,
    ['save-as', 'open'] as const,
  ])(
    'maps a %s %s failure after replacement to reload failure without clearing dirty',
    async (operation, failurePoint) => {
      const buildSlides = vi.fn(() => {
        if (failurePoint === 'build') throw new Error('render rebuild failed')
        return []
      })
      const { handlers, session, dependencies } = createHarness({ buildSlides })
      dependencies.openPptx = vi.fn(async () => {
        if (failurePoint === 'open') throw new Error('reopen failed')
        return session.opened
      })

      const result =
        operation === 'save' ? await handlers.save(42) : await handlers.saveAs(42, 'deck.pptx')

      expectFailed(result, 'SAVE_RELOAD_FAILED', true)
      expect(session.metaDirty).toBe(true)
      expect(session.path).toBe('/decks/current.pptx')
    },
  )

  it('keeps a real partially patchable deck dirty and retryable after temp generation failure', async () => {
    const opened = await openPptx(pptxFixture('01_standard_business.pptx'))
    const firstSlide = opened.deck.slides[0]!
    const first = addElement(firstSlide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'valid first handler patch' }] }],
    })
    first.transform.offset.x += 1
    first.dirtyTransform = true

    const secondSlide = opened.deck.slides[1]!
    const second = addElement(secondSlide, {
      kind: 'rect',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'invalid later handler patch' }] }],
    })
    second.fill = { type: 'gradient', stops: undefined } as unknown as Fill
    second.dirtyFill = true

    let generatedBytes: Uint8Array | undefined
    const generatePptx = vi.fn(async (saveSession: SlidesSaveSession) => {
      generatedBytes = await savePptx(saveSession.opened)
    })
    const { handlers, session } = createHarness({
      replaceTarget: async (options) => {
        await options.generate('/unused-temp.pptx')
        return success({ filePath: options.targetPath, targetChanged: true, generated: undefined })
      },
      generatePptx,
      readBytes: async () => generatedBytes!,
      openPptx,
    })
    session.opened = opened

    const failed = await handlers.save(42)

    expectFailed(failed, 'SAVE_SERIALIZE_FAILED', false)
    expect(session.metaDirty).toBe(true)
    expect(firstSlide.structureDirty).toBe(true)
    expect(first.dirtyTransform).toBe(true)
    expect(secondSlide.structureDirty).toBe(true)
    expect(second.dirtyFill).toBe(true)

    second.fill = { type: 'solid', color: '#112233' }
    await expect(handlers.save(42)).resolves.toMatchObject({ status: 'success' })
    expect(generatePptx).toHaveBeenCalledTimes(2)
    expect(session.metaDirty).toBe(false)
    expect(session.opened).not.toBe(opened)
    expect(session.opened.deck.slides[0]!.structureDirty).toBeUndefined()
    expect(session.opened.deck.slides[1]!.structureDirty).toBeUndefined()
  })

  it.each(['save', 'save-as'] as const)(
    'keeps a successful %s result when a synchronous external hook throws',
    async (operation) => {
      const throwingHook = vi.fn(() => {
        throw new Error('recent/opened hook failed')
      })
      const { handlers, session, reportNonCriticalError } = createHarness({
        nonCriticalEffects: [throwingHook],
      })
      session.readOnly = true

      const result =
        operation === 'save' ? await handlers.save(42) : await handlers.saveAs(42, 'deck.pptx')

      expect(result.status).toBe('success')
      expect(session.metaDirty).toBe(false)
      expect(session.readOnly).toBe(false)
      expect(session.path).toBe(operation === 'save' ? '/decks/current.pptx' : '/decks/copy.pptx')
      expect(reportNonCriticalError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'recent/opened hook failed' }),
      )
    },
  )

  it.each([
    ['save', '/decks/current.pptx', false] as const,
    ['save', '', true] as const,
    ['save-as', '/decks/current.pptx', true] as const,
  ])(
    'reports whether a successful %s changed the session path',
    async (operation, path, changed) => {
      const effect = vi.fn()
      const { handlers, session } = createHarness({ nonCriticalEffects: [effect] })
      session.path = path

      const result =
        operation === 'save' ? await handlers.save(42) : await handlers.saveAs(42, 'deck.pptx')

      expect(result.status).toBe('success')
      expect(effect).toHaveBeenCalledWith(expect.objectContaining({ pathChanged: changed }))
    },
  )

  it('returns the original failed diagnostic when the host diagnostic callback throws', async () => {
    let published: OfficeDiagnostic | undefined
    const publishDiagnostic = vi.fn((_webContentsId: number, diagnostic: OfficeDiagnostic) => {
      published = diagnostic
      throw new Error('host callback failed')
    })
    const { handlers, reportNonCriticalError } = createHarness({
      replaceTarget: vi.fn(async () => {
        throw new Error('write failed')
      }),
      publishDiagnostic,
    })

    const result = await handlers.save(42)

    expectFailed(result, 'SAVE_SERIALIZE_FAILED', false)
    expect(publishDiagnostic).toHaveBeenCalledWith(
      42,
      result.status === 'failed' ? result.error : null,
    )
    if (result.status === 'failed') {
      expect(published).toBe(result.error)
    }
    expect(reportNonCriticalError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'host callback failed' }),
    )
  })
})
