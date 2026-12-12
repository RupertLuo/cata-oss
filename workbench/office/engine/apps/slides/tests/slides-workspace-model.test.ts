import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { openPptx, type OpenedPptx } from '@genoffice/pptx-engine'
import type { RenderSlide } from '@genoffice/pptx-render'

import type { Session } from '../src/main/session-state'
import {
  confirmSlidesWorkspaceSave,
  loadSlidesWorkspace,
  serializeSlidesWorkspace,
} from '../src/main/slides-workspace-model'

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

function session(opened: OpenedPptx): Session {
  return {
    path: 'C:\\workspace\\deck.pptx',
    sourceSha256: 'source-digest',
    opened,
    fitWidthPx: 960,
    undoStack: [{ slides: [], entries: new Map(), size: { cx: 1, cy: 1 } }],
    redoStack: [{ slides: [], entries: new Map(), size: { cx: 2, cy: 2 } }],
    metaDirty: true,
    htmlPages: [{}],
    transformPreview: true,
    masterEdit: { partPath: 'ppt/slideMasters/slideMaster1.xml', slide: opened.deck.slides[0]! },
  }
}

describe('Slides workspace model boundary', () => {
  it('serializes a local candidate and transactionally installs Host-owned bytes as clean state', async () => {
    const source = fixture()
    const original = await openPptx(source)
    const current = session(original)
    const candidate = await serializeSlidesWorkspace(current)
    expect(candidate).not.toBe(source)
    expect((await openPptx(candidate)).deck.slides.length).toBe(original.deck.slides.length)

    original.deck.slides.splice(1)
    const result = await loadSlidesWorkspace(current, candidate, (opened) =>
      opened.deck.slides.map(() => ({}) as RenderSlide),
    )
    expect(result.path).toBe('')
    expect(result.dirty).toBe(false)
    expect(result.recovered).toBe(false)
    expect(result.slides.length).toBeGreaterThan(1)
    expect(current.path).toBe('')
    expect(current.sourceSha256).toBeUndefined()
    expect(current.opened.deck.slides.length).toBe(result.slides.length)
    expect(current.undoStack).toEqual([])
    expect(current.redoStack).toEqual([])
    expect(current.metaDirty).toBe(false)
    expect(current.htmlPages).toBeNull()
    expect(current.transformPreview).toBe(false)
    expect(current.masterEdit).toBeNull()
  })

  it('rejects invalid Host bytes without changing the live model or undo stacks', async () => {
    const current = session(await openPptx(fixture()))
    const opened = current.opened
    const path = current.path
    const undo = current.undoStack
    const redo = current.redoStack
    await expect(
      loadSlidesWorkspace(current, new Uint8Array([0x50, 0x4b, 0x03, 0x04]), () => []),
    ).rejects.toThrow('workspace presentation package is invalid')
    expect(current.opened).toBe(opened)
    expect(current.path).toBe(path)
    expect(current.undoStack).toBe(undo)
    expect(current.redoStack).toBe(redo)
  })

  it('clears local history only after the Host confirms a save', async () => {
    const current = session(await openPptx(fixture()))

    confirmSlidesWorkspaceSave(current)

    expect(current.undoStack).toEqual([])
    expect(current.redoStack).toEqual([])
    expect(current.metaDirty).toBe(false)
  })
})
