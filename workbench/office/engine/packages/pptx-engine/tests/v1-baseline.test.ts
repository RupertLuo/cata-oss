import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { openPptx, savePptx, type OpenedPptx, type TextElement } from '../src/index'

const FIXTURE_NAME = '01_standard_business.pptx'
const FIXTURE_SHA256 = 'faddc03270215218e78720f1c8f6e3aa862891a432f71e7ec9f3d13ea7902048'
const MEDIA_SHA256 = '77a06fb952117f359052f30f2c53d2f5f1a272ecd9e872db603158404e265399'
const EDITED_TEXT = 'Suite v1 edited text'
const here = dirname(fileURLToPath(import.meta.url))
const fixturePath = join(here, 'fixtures', FIXTURE_NAME)

function fixtureBytes(): Uint8Array {
  return new Uint8Array(readFileSync(fixturePath))
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function entryHashes(
  opened: OpenedPptx,
  include: (path: string) => boolean = () => true,
): Map<string, string> {
  return new Map(
    [...opened.archive.entries]
      .filter(([path]) => include(path))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, bytes]) => [path, sha256(bytes)]),
  )
}

function driftedEntries(before: Map<string, string>, after: Map<string, string>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter((path) => before.get(path) !== after.get(path)).sort()
}

function textElement(opened: OpenedPptx, slideIndex: number, elementIndex: number): TextElement {
  const element = opened.deck.slides[slideIndex]?.elements[elementIndex]
  if (!element || (element.type !== 'text' && element.type !== 'shape') || !element.text) {
    throw new Error(
      `PPTX v1 baseline: missing editable text element at ${slideIndex}:${elementIndex}`,
    )
  }
  return element
}

function assertEditedText(opened: OpenedPptx): void {
  const runs = textElement(opened, 0, 0).text!.paragraphs.flatMap((paragraph) => paragraph.runs)
  if (runs.length !== 1 || runs[0]?.text !== EDITED_TEXT) {
    throw new Error('PPTX v1 baseline: edited target text did not round-trip exactly')
  }
}

describe('PPTX v1 engine compatibility baseline', () => {
  it('parses the public fixture with stable slide, text, shape, and picture structure', async () => {
    const source = fixtureBytes()
    expect(sha256(source)).toBe(FIXTURE_SHA256)

    const opened = await openPptx(source)
    expect(opened.archive.readPresentation().slidePaths).toEqual([
      'ppt/slides/slide1.xml',
      'ppt/slides/slide2.xml',
      'ppt/slides/slide3.xml',
      'ppt/slides/slide4.xml',
      'ppt/slides/slide5.xml',
    ])
    expect(opened.deck.slides.map((slide) => slide.elements.map(({ type }) => type))).toEqual([
      ['text', 'text'],
      ['text', 'text'],
      ['text', 'shape', 'picture'],
      ['text', 'table'],
      ['text', 'text'],
    ])
    const elementIds = opened.deck.slides.flatMap((slide) =>
      slide.elements.map((element) => element.id),
    )
    expect(new Set(elementIds).size).toBe(elementIds.length)
    expect(elementIds.every((id) => /^(?:sp|pic|tbl)_[0-9a-z]+$/.test(id))).toBe(true)

    const shape = opened.deck.slides[2]!.elements[1]
    expect(shape).toMatchObject({
      id: expect.stringMatching(/^sp_[0-9a-z]+$/),
      type: 'shape',
      presetGeometry: 'rect',
      transform: {
        offset: { x: 914400, y: 457200, cx: 10286400, cy: 1371600 },
      },
    })
    const picture = opened.deck.slides[2]!.elements[2]
    expect(picture).toMatchObject({
      id: expect.stringMatching(/^pic_[0-9a-z]+$/),
      type: 'picture',
      mediaRef: 'ppt/media/image1.png',
      transform: {
        offset: { x: 10286400, y: 228600, cx: 1000000, cy: 600000 },
      },
    })
    expect(textElement(opened, 0, 0).text!.paragraphs[0]!.runs).toHaveLength(1)
    expect(entryHashes(opened, (path) => path.startsWith('ppt/media/'))).toEqual(
      new Map([['ppt/media/image1.png', MEDIA_SHA256]]),
    )
  })

  it('preserves every original ZIP entry when saved without edits', async () => {
    const opened = await openPptx(fixtureBytes())
    const before = entryHashes(opened)
    const reopened = await openPptx(await savePptx(opened))

    expect(driftedEntries(before, entryHashes(reopened))).toEqual([])
    expect(sha256(fixtureBytes())).toBe(FIXTURE_SHA256)
  })

  it('round-trips one text run without media, relationship, or untouched-slide drift', async () => {
    const opened = await openPptx(fixtureBytes())
    const originalEntries = entryHashes(opened)
    const originalMedia = entryHashes(opened, (path) => path.startsWith('ppt/media/'))
    const originalRelationships = entryHashes(opened, (path) => path.endsWith('.rels'))
    const originalUntouchedSlides = entryHashes(
      opened,
      (path) => path.startsWith('ppt/slides/slide') && path !== 'ppt/slides/slide1.xml',
    )

    const target = textElement(opened, 0, 0)
    target.text!.paragraphs[0]!.runs[0]!.text = EDITED_TEXT
    target.dirty = true

    const firstReopen = await openPptx(await savePptx(opened))
    assertEditedText(firstReopen)
    expect(driftedEntries(originalEntries, entryHashes(firstReopen))).toEqual([
      'ppt/slides/slide1.xml',
    ])
    expect(
      driftedEntries(
        originalMedia,
        entryHashes(firstReopen, (p) => p.startsWith('ppt/media/')),
      ),
    ).toEqual([])
    expect(
      driftedEntries(
        originalRelationships,
        entryHashes(firstReopen, (p) => p.endsWith('.rels')),
      ),
    ).toEqual([])
    expect(
      driftedEntries(
        originalUntouchedSlides,
        entryHashes(
          firstReopen,
          (path) => path.startsWith('ppt/slides/slide') && path !== 'ppt/slides/slide1.xml',
        ),
      ),
    ).toEqual([])

    const stableEntries = entryHashes(firstReopen)
    const stableStructure = firstReopen.deck.slides.map((slide) =>
      slide.elements.map((element) => ({
        type: element.type,
        placeholder: element.placeholder,
        transform: element.transform,
      })),
    )
    const secondReopen = await openPptx(await savePptx(firstReopen))
    assertEditedText(secondReopen)
    expect(driftedEntries(stableEntries, entryHashes(secondReopen))).toEqual([])
    expect(
      secondReopen.deck.slides.map((slide) =>
        slide.elements.map((element) => ({
          type: element.type,
          placeholder: element.placeholder,
          transform: element.transform,
        })),
      ),
    ).toEqual(stableStructure)
    expect(
      secondReopen.deck.slides.every(
        (slide) =>
          new Set(slide.elements.map((element) => element.id)).size === slide.elements.length,
      ),
    ).toBe(true)
    expect(sha256(fixtureBytes())).toBe(FIXTURE_SHA256)
  })
})
