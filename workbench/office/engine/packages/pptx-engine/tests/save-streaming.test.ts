import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import {
  openPptx,
  savePptx,
  savePptxToFile,
  commitSaved,
  addElement,
  type Fill,
  type OpenedPptx,
} from '../src/index'

const here = dirname(fileURLToPath(import.meta.url))
const fx = (name: string) => readFileSync(join(here, 'fixtures', name))
const out = () => join(mkdtempSync(join(tmpdir(), 'save-stream-')), 'out.pptx')

function commitSnapshot(opened: OpenedPptx) {
  return {
    slides: opened.deck.slides.map((slide) => ({
      originalXml: slide.originalXml,
      structureDirty: Object.hasOwn(slide, 'structureDirty') ? slide.structureDirty : 'absent',
      elements: slide.elements.map((element) => ({
        originalXml: element.anchor.originalXml,
        dirty: Object.hasOwn(element, 'dirty') ? element.dirty : 'absent',
        dirtyTransform: Object.hasOwn(element, 'dirtyTransform')
          ? element.dirtyTransform
          : 'absent',
        dirtyFill: Object.hasOwn(element, 'dirtyFill') ? element.dirtyFill : 'absent',
        dirtyStroke: Object.hasOwn(element, 'dirtyStroke') ? element.dirtyStroke : 'absent',
        dirtySrcRect: Object.hasOwn(element, 'dirtySrcRect') ? element.dirtySrcRect : 'absent',
        dirtyPPr: Object.hasOwn(element, 'dirtyPPr') ? structuredClone(element.dirtyPPr) : 'absent',
      })),
    })),
    archive: [...opened.archive.entries].map(([path, bytes]) => [
      path,
      Buffer.from(bytes).toString('base64'),
    ]),
  }
}

function archiveEntryBase64(opened: OpenedPptx, path: string): string {
  return Buffer.from(opened.archive.entries.get(path)!).toString('base64')
}

function archiveEntryHashes(opened: OpenedPptx): Map<string, string> {
  return new Map(
    [...opened.archive.entries].map(([path, bytes]) => [
      path,
      createHash('sha256').update(bytes).digest('hex'),
    ]),
  )
}

describe('savePptxToFile', () => {
  it('writes a package that reopens with the same slides as the in-memory save', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const target = out()
    await savePptxToFile(opened, target)

    const fromDisk = await openPptx(readFileSync(target))
    const fromMemory = await openPptx(
      await savePptx(await openPptx(fx('01_standard_business.pptx'))),
    )
    expect(fromDisk.deck.slides.length).toBe(fromMemory.deck.slides.length)
    expect([...fromDisk.archive.entries.keys()].sort()).toEqual(
      [...fromMemory.archive.entries.keys()].sort(),
    )
  })

  it('carries unsaved edits into the streamed file', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    addElement(opened.deck.slides[0]!, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'streamed edit', bold: true, fontSize: 28 }] }],
    })
    const target = out()
    await savePptxToFile(opened, target)

    const reopened = await openPptx(readFileSync(target))
    const xml = reopened.archive.readText(reopened.deck.slides[0]!.path)!
    expect(xml).toContain('streamed edit')
  })

  it('stores already-compressed media instead of deflating it again', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const target = out()
    await savePptxToFile(opened, target)

    const zip = await JSZip.loadAsync(readFileSync(target))
    const sizes = (name: string) =>
      (
        zip.files[name] as unknown as {
          _data: { compressedSize: number; uncompressedSize: number }
        }
      )._data
    const media = Object.keys(zip.files).filter((name) => /\.(png|jpe?g|gif)$/i.test(name))
    expect(media.length).toBeGreaterThan(0)
    // STORE leaves the bytes untouched, so the two sizes match exactly
    for (const name of media) {
      const { compressedSize, uncompressedSize } = sizes(name)
      expect(compressedSize, name).toBe(uncompressedSize)
    }
    // xml parts are still deflated
    const xml = sizes('ppt/presentation.xml')
    expect(xml.compressedSize).toBeLessThan(xml.uncompressedSize)
  })

  // commitSaved replaces the post-save reopen; a stale anchor would silently
  // revert the first edit on the second save.
  it('commitSaved: two consecutive edit+save cycles keep both edits', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const slide = opened.deck.slides[0]!
    addElement(slide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'FIRST_CYCLE_EDIT' }] }],
    })
    await savePptx(opened)
    commitSaved(opened)
    expect(slide.structureDirty).toBeUndefined()

    addElement(slide, {
      kind: 'textbox',
      offset: { x: 914400, y: 2286000, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'SECOND_CYCLE_EDIT' }] }],
    })
    const finalBytes = await savePptx(opened)

    const reopened = await openPptx(finalBytes)
    const xml = reopened.archive.readText(slide.path)!
    expect(xml).toContain('FIRST_CYCLE_EDIT')
    expect(xml).toContain('SECOND_CYCLE_EDIT')
  })

  it('one text edit changes only its slide part in the reopened archive', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const slide = opened.deck.slides[0]!
    const element = slide.elements.find(
      (candidate) =>
        (candidate.type === 'text' || candidate.type === 'shape') &&
        candidate.text?.paragraphs[0]?.runs[0],
    )
    expect(element?.type === 'text' || element?.type === 'shape').toBe(true)
    if (!element || (element.type !== 'text' && element.type !== 'shape') || !element.text) return
    element.text.paragraphs[0]!.runs[0]!.text += ' — hash-preservation edit'
    element.dirty = true
    const before = archiveEntryHashes(opened)

    const reopened = await openPptx(await savePptx(opened))
    const after = archiveEntryHashes(reopened)
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      (path) => before.get(path) !== after.get(path),
    )

    expect(changed).toEqual([slide.path])
  })

  it('commitSaved leaves the entire model and archive untouched when a later real patch throws', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    expect(opened.deck.slides.length).toBeGreaterThanOrEqual(2)

    const firstSlide = opened.deck.slides[0]!
    const first = addElement(firstSlide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'valid first patch' }] }],
    })
    first.transform.offset.x += 1
    first.dirtyTransform = true

    const secondSlide = opened.deck.slides[1]!
    const second = addElement(secondSlide, {
      kind: 'rect',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'invalid later patch' }] }],
    })
    second.fill = { type: 'gradient', stops: undefined } as unknown as Fill
    second.dirtyFill = true

    const before = commitSnapshot(opened)

    expect(() => commitSaved(opened)).toThrow()
    expect(commitSnapshot(opened)).toEqual(before)
  })

  it('commitSaved rolls back an earlier archive write when a later archive write throws', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    expect(opened.deck.slides.length).toBeGreaterThanOrEqual(2)

    for (const [index, slide] of opened.deck.slides.slice(0, 2).entries()) {
      addElement(slide, {
        kind: 'textbox',
        offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
        paragraphs: [{ runs: [{ text: `valid archive patch ${index + 1}` }] }],
      })
    }

    const before = commitSnapshot(opened)
    const entries = opened.archive.entries
    const originalSet = entries.set
    let writes = 0
    entries.set = function failingSecondWrite(key, value) {
      writes += 1
      if (writes === 2) throw new Error('injected second archive write failure')
      return originalSet.call(this, key, value)
    }

    try {
      expect(() => commitSaved(opened)).toThrow('injected second archive write failure')
    } finally {
      entries.set = originalSet
    }
    expect(commitSnapshot(opened)).toEqual(before)
  })

  it('commitSaved restores archives and recoverable model fields without replacing an apply error when one rollback field throws', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const firstSlide = opened.deck.slides[0]!
    const first = addElement(firstSlide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'first model rollback probe' }] }],
    })
    first.transform.offset.x += 1
    first.dirtyTransform = true
    addElement(opened.deck.slides[1]!, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'second archive mutation probe' }] }],
    })

    const applyError = new Error('original model apply failure')
    const rollbackError = new Error('model rollback setter failure')
    let originalXmlWrites = 0
    opened.deck.slides[0] = new Proxy(firstSlide, {
      defineProperty(target, key, descriptor) {
        if (key === 'originalXml') {
          originalXmlWrites += 1
          if (originalXmlWrites === 1) {
            Reflect.defineProperty(target, key, descriptor)
            throw applyError
          }
          throw rollbackError
        }
        return Reflect.defineProperty(target, key, descriptor)
      },
    })
    const before = commitSnapshot(opened)

    let caught: unknown
    try {
      commitSaved(opened)
    } catch (error) {
      caught = error
    }

    expect(caught).toBe(applyError)
    expect((caught as Error).message).toBe('original model apply failure')
    expect((caught as Error & { rollbackErrors?: unknown[] }).rollbackErrors).toContain(
      rollbackError,
    )
    const after = commitSnapshot(opened)
    expect(after.archive).toEqual(before.archive)
    expect(after.slides[0]!.originalXml).not.toBe(before.slides[0]!.originalXml)
    expect({ ...after.slides[0]!, originalXml: before.slides[0]!.originalXml }).toEqual(
      before.slides[0],
    )
    expect(after.slides.slice(1)).toEqual(before.slides.slice(1))
  })

  it.each([
    [
      'a non-writable originalXml field',
      (opened: OpenedPptx) => {
        const element = addElement(opened.deck.slides[0]!, {
          kind: 'textbox',
          offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
          paragraphs: [{ runs: [{ text: 'non-writable anchor' }] }],
        })
        Object.defineProperty(element.anchor, 'originalXml', {
          value: element.anchor.originalXml,
          writable: false,
          configurable: false,
          enumerable: true,
        })
      },
    ],
    [
      'a non-configurable accessor',
      (opened: OpenedPptx) => {
        const slide = opened.deck.slides[0]!
        addElement(slide, {
          kind: 'textbox',
          offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
          paragraphs: [{ runs: [{ text: 'accessor slide' }] }],
        })
        const originalXml = slide.originalXml
        Object.defineProperty(slide, 'originalXml', {
          configurable: false,
          enumerable: true,
          get: () => originalXml,
          set: () => {
            throw new Error('accessor setter must not run')
          },
        })
      },
    ],
    [
      'a missing field on a non-extensible object',
      (opened: OpenedPptx) => {
        const element = addElement(opened.deck.slides[0]!, {
          kind: 'textbox',
          offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
          paragraphs: [{ runs: [{ text: 'sealed missing anchor' }] }],
        })
        Reflect.deleteProperty(element.anchor, 'originalXml')
        Object.preventExtensions(element.anchor)
      },
    ],
    [
      'a non-configurable dirty flag',
      (opened: OpenedPptx) => {
        const element = addElement(opened.deck.slides[0]!, {
          kind: 'textbox',
          offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
          paragraphs: [{ runs: [{ text: 'fixed dirty flag' }] }],
        })
        Object.defineProperty(element, 'dirtyTransform', {
          value: true,
          writable: true,
          configurable: false,
          enumerable: true,
        })
      },
    ],
  ])('commitSaved rejects %s before mutating model or archive', async (_label, arrange) => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    arrange(opened)
    const before = commitSnapshot(opened)

    expect(() => commitSaved(opened)).toThrow(/cannot atomically commit/i)
    expect(commitSnapshot(opened)).toEqual(before)
  })

  it('commitSaved continues restoring later archives when one native archive restore throws', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const firstSlide = opened.deck.slides[0]!
    addElement(firstSlide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'first restore failure probe' }] }],
    })
    const secondSlide = opened.deck.slides[1]!
    addElement(secondSlide, {
      kind: 'textbox',
      offset: { x: 914400, y: 914400, cx: 6096000, cy: 914400 },
      paragraphs: [{ runs: [{ text: 'second restore continuation probe' }] }],
    })

    const applyError = new Error('model apply triggers archive rollback')
    let originalXmlWrites = 0
    opened.deck.slides[0] = new Proxy(firstSlide, {
      defineProperty(target, key, descriptor) {
        if (key === 'originalXml' && originalXmlWrites++ === 0) throw applyError
        return Reflect.defineProperty(target, key, descriptor)
      },
    })

    const entries = opened.archive.entries
    const firstBefore = archiveEntryBase64(opened, firstSlide.path)
    const secondBefore = archiveEntryBase64(opened, secondSlide.path)
    const archiveRollbackError = new Error('injected native archive restore failure')
    const nativeSet = Map.prototype.set
    let targetWrites = 0
    Map.prototype.set = function failFirstRestore(key, value) {
      if (this === entries && (key === firstSlide.path || key === secondSlide.path)) {
        targetWrites += 1
        if (targetWrites === 3) throw archiveRollbackError
      }
      return nativeSet.call(this, key, value)
    }

    let caught: unknown
    try {
      commitSaved(opened)
    } catch (error) {
      caught = error
    } finally {
      Map.prototype.set = nativeSet
    }

    expect(caught).toBe(applyError)
    expect((caught as Error & { rollbackErrors?: unknown[] }).rollbackErrors).toContain(
      archiveRollbackError,
    )
    expect(archiveEntryBase64(opened, firstSlide.path)).not.toBe(firstBefore)
    expect(archiveEntryBase64(opened, secondSlide.path)).toBe(secondBefore)
  })
})

describe('savePptxToFile error containment', () => {
  it('rejects instead of throwing past the caller when the target is unwritable', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    let uncaught: unknown = null
    const onUncaught = (error: unknown) => {
      uncaught = error
    }
    process.on('uncaughtException', onUncaught)
    try {
      await expect(savePptxToFile(opened, '/definitely/not/a/directory/out.pptx')).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 200))
    } finally {
      process.off('uncaughtException', onUncaught)
    }
    expect(uncaught).toBeNull()
  })
})
