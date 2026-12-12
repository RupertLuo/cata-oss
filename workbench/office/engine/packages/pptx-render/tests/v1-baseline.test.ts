import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { openPptx } from '../../pptx-engine/src/index'
import { buildRenderSlide, type PictureRenderNode, type ShapeRenderNode } from '../src/index'

const here = dirname(fileURLToPath(import.meta.url))
const fixturePath = join(here, '../../pptx-engine/tests/fixtures/01_standard_business.pptx')
const MEDIA_SENTINEL = 'data:image/png;base64,cHVibGljLWZpeHR1cmU='

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function renderedText(node: ShapeRenderNode): string {
  return (
    node.text?.lines
      .flatMap((line) => line.runs)
      .filter((run) => !run.isBullet)
      .map((run) => run.text)
      .join('') ?? ''
  )
}

describe('PPTX v1 structural render baseline', () => {
  it('builds the public fixture in slide and z order with stable text, picture, and shape structure', async () => {
    const opened = await openPptx(new Uint8Array(readFileSync(fixturePath)))
    const requestedMedia: string[] = []
    const rendered = opened.deck.slides.map((slide, index) =>
      buildRenderSlide(slide, opened.deck.size, {
        fitWidthPx: 1280,
        slideNo: index + 1,
        media: (mediaRef) => {
          requestedMedia.push(mediaRef)
          return MEDIA_SENTINEL
        },
      }),
    )

    expect(rendered).toHaveLength(5)
    expect(rendered.map((slide) => slide.nodes.map((node) => node.sourceId))).toEqual(
      opened.deck.slides.map((slide) => slide.elements.map((element) => element.id)),
    )
    expect(rendered.map((slide) => slide.nodes.map((node) => node.type))).toEqual([
      ['text', 'text'],
      ['text', 'text'],
      ['text', 'shape', 'picture'],
      ['text', 'table'],
      ['text', 'text'],
    ])

    const title = rendered[0]!.nodes[0] as ShapeRenderNode
    expect(title.type).toBe('text')
    expect(renderedText(title).length).toBeGreaterThan(0)
    expect(sha256(renderedText(title))).toBe(
      'be250202159838f76619f4419bac9161d4cf192b5776c8438825396e2c32e45f',
    )

    const shape = rendered[2]!.nodes[1] as ShapeRenderNode
    expect(shape).toMatchObject({
      sourceId: opened.deck.slides[2]!.elements[1]!.id,
      type: 'shape',
      presetGeometry: 'rect',
    })
    expect(shape.box.x).toBeCloseTo(96.0024, 3)
    expect(shape.box.y).toBeCloseTo(48.0012, 3)
    expect(shape.box.w).toBeCloseTo(1079.964, 3)
    expect(shape.box.h).toBeCloseTo(144.0036, 3)

    const picture = rendered[2]!.nodes[2] as PictureRenderNode
    expect(picture).toMatchObject({
      sourceId: opened.deck.slides[2]!.elements[2]!.id,
      type: 'picture',
      dataUrl: MEDIA_SENTINEL,
    })
    expect(picture.box.x).toBeGreaterThan(shape.box.x)
    expect(requestedMedia).toEqual(['ppt/media/image1.png'])
  })
})
