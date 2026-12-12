import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  boundaryGapContent,
  clearPageGapOverlays,
  GAP_BAND,
  inlineGapMargins,
  makeGapEl,
  normalizePageGapBands,
  paperRenderScale,
  pushTableBoundaryGap,
  renderPageGapOverlay,
  setPageGaps,
  type GapMetrics,
  type PageGapSpec,
} from '../src/renderer/editor/pagination-gaps'
import { editorExtensions } from '../src/renderer/editor/extensions'

const bandTops = (gap: HTMLElement): number[] =>
  Array.from(gap.querySelectorAll<HTMLElement>('.page-gap-band')).map((band) =>
    Number.parseFloat(band.style.top),
  )

describe('paper render scale', () => {
  it('reads the actual CSS zoom instead of deriving it from rounded widths', () => {
    const zoomRoot = document.createElement('div')
    zoomRoot.className = 'doc-zoom'
    zoomRoot.style.zoom = '0.8'
    const paper = document.createElement('div')
    paper.className = 'doc-page'
    zoomRoot.appendChild(paper)
    document.body.appendChild(zoomRoot)

    expect(paperRenderScale(paper)).toBeCloseTo(0.8, 6)
    zoomRoot.remove()
  })

  it('falls back to one without a valid positive CSS zoom', () => {
    const paper = document.createElement('div')
    paper.className = 'doc-page'
    document.body.appendChild(paper)

    expect(paperRenderScale(paper)).toBe(1)
    paper.remove()
  })
})

describe('inline page-gap horizontal metrics', () => {
  const paper = { left: 100, right: 916 }

  it('does not count normal paper margins twice', () => {
    expect(
      inlineGapMargins({ marginLeft: 96, marginRight: 96 }, { left: 196, right: 820 }, paper, 1),
    ).toEqual({ marginLeft: 96, marginRight: 96 })
  })

  it('adds only indentation beyond the paper content box', () => {
    expect(
      inlineGapMargins({ marginLeft: 96, marginRight: 96 }, { left: 220, right: 808 }, paper, 1),
    ).toEqual({ marginLeft: 120, marginRight: 108 })
  })
})

describe('physical page gap DOM', () => {
  it('wraps a direct inline gap with a semantic line boundary', () => {
    const boundary = makeGapEl(
      {
        bodyRemainder: 20,
        blankPageHeights: [],
        marginTop: 10,
        marginBottom: 10,
        marginLeft: 96,
        marginRight: 96,
      },
      'inline',
    )

    expect(boundary.className).toBe('page-gap-inline-boundary')
    expect(boundary.firstElementChild?.tagName).toBe('BR')
    expect(boundary.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
    expect(boundary.lastElementChild?.classList.contains('page-gap-inline')).toBe(true)
  })

  it.each(['block', 'inline', 'table'] as const)(
    'normalizes %s boundary anchors to one physical paper plus one band',
    (kind) => {
      const wrap = document.createElement('div')
      wrap.className = 'page-wrap'
      const paper = document.createElement('div')
      paper.className = 'doc-page'
      Object.defineProperty(paper, 'offsetWidth', { configurable: true, value: 816 })
      paper.getBoundingClientRect = () => new DOMRect(0, 0, 816, 3000)
      const owner = document.createElement(
        kind === 'table' ? 'tr' : kind === 'inline' ? 'span' : 'div',
      )
      owner.className = 'page-gap'
      owner.style.height = '100px'
      const first = document.createElement('span')
      first.className = 'page-gap-band'
      if (kind === 'table') {
        owner.dataset.pageGapOverlayId = 'table-1'
        const overlay = document.createElement('div')
        overlay.className = 'page-gap-paper-overlay'
        overlay.dataset.pageGapOverlayId = 'table-1'
        overlay.appendChild(first)
        wrap.appendChild(overlay)
      } else owner.appendChild(first)
      const nextOwner = document.createElement('div')
      nextOwner.className = 'page-gap'
      const next = document.createElement('span')
      next.className = 'page-gap-band'
      nextOwner.appendChild(next)
      first.getBoundingClientRect = () => new DOMRect(0, 100, 0, 28)
      next.getBoundingClientRect = () =>
        new DOMRect(0, 1200 + (Number.parseFloat(owner.style.height) - 100), 0, 28)
      paper.append(owner, nextOwner)
      wrap.appendChild(paper)
      document.body.appendChild(wrap)

      normalizePageGapBands(paper, [1056, 1056, 1056])

      expect(Number.parseFloat(owner.style.height)).toBeCloseTo(84, 5)
      expect(next.getBoundingClientRect().top - first.getBoundingClientRect().top).toBe(1084)
      wrap.remove()
    },
  )

  it('reanchors a following table overlay before applying another correction', () => {
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    wrap.getBoundingClientRect = () => new DOMRect(0, 0, 816, 3000)
    const paper = document.createElement('div')
    paper.className = 'doc-page'
    Object.defineProperty(paper, 'offsetWidth', { configurable: true, value: 816 })
    paper.getBoundingClientRect = () => new DOMRect(0, 0, 816, 3000)
    const owner = document.createElement('div')
    owner.className = 'page-gap'
    owner.style.height = '100px'
    const first = owner.appendChild(document.createElement('span'))
    first.className = 'page-gap-band'
    first.getBoundingClientRect = () => new DOMRect(0, 100, 0, 28)
    const tableMarker = document.createElement('tr')
    tableMarker.className = 'page-gap'
    tableMarker.dataset.pageGapOverlayId = 'table-next'
    tableMarker.getBoundingClientRect = () =>
      new DOMRect(0, 1200 + (Number.parseFloat(owner.style.height) - 100), 0, 100)
    paper.append(owner, tableMarker)
    const overlay = document.createElement('div')
    overlay.className = 'page-gap-paper-overlay'
    overlay.dataset.pageGapOverlayId = 'table-next'
    overlay.style.top = '1200px'
    overlay.getBoundingClientRect = () =>
      new DOMRect(0, Number.parseFloat(overlay.style.top), 816, 100)
    const next = overlay.appendChild(document.createElement('span'))
    next.className = 'page-gap-band'
    next.getBoundingClientRect = () => new DOMRect(0, Number.parseFloat(overlay.style.top), 0, 28)
    wrap.append(paper, overlay)
    document.body.appendChild(wrap)

    normalizePageGapBands(paper, [1056, 1056, 1056])

    expect(Number.parseFloat(overlay.style.top)).toBe(1184)
    expect(next.getBoundingClientRect().top - first.getBoundingClientRect().top).toBe(1084)
    wrap.remove()
  })

  it('resizes the current table overlay and paper surface with its corrected marker', () => {
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    wrap.getBoundingClientRect = () => new DOMRect(0, 0, 816, 3000)
    const paper = document.createElement('div')
    paper.className = 'doc-page'
    Object.defineProperty(paper, 'offsetWidth', { configurable: true, value: 816 })
    paper.getBoundingClientRect = () => new DOMRect(0, 0, 816, 3000)
    const tableMarker = document.createElement('tr')
    tableMarker.className = 'page-gap'
    tableMarker.dataset.pageGapOverlayId = 'table-current'
    tableMarker.style.height = '100px'
    tableMarker.getBoundingClientRect = () =>
      new DOMRect(0, 100, 816, Number.parseFloat(tableMarker.style.height))
    const nextOwner = document.createElement('div')
    nextOwner.className = 'page-gap'
    const next = nextOwner.appendChild(document.createElement('span'))
    next.className = 'page-gap-band'
    next.getBoundingClientRect = () =>
      new DOMRect(0, 1200 + (Number.parseFloat(tableMarker.style.height) - 100), 0, 28)
    paper.append(tableMarker, nextOwner)

    const overlay = document.createElement('div')
    overlay.className = 'page-gap-paper-overlay'
    overlay.dataset.pageGapOverlayId = 'table-current'
    overlay.style.top = '100px'
    overlay.style.height = '100px'
    overlay.getBoundingClientRect = () =>
      new DOMRect(0, 100, 816, Number.parseFloat(overlay.style.height))
    const surface = overlay.appendChild(document.createElement('div'))
    surface.className = 'page-gap-paper-surface'
    surface.style.height = '80px'
    const current = surface.appendChild(document.createElement('span'))
    current.className = 'page-gap-band'
    current.getBoundingClientRect = () => new DOMRect(0, 100, 0, 28)
    wrap.append(paper, overlay)
    document.body.appendChild(wrap)

    normalizePageGapBands(paper, [1056, 1056])

    expect(tableMarker.style.height).toBe('84px')
    expect(overlay.style.height).toBe('84px')
    expect(surface.style.height).toBe('64px')
    expect(next.getBoundingClientRect().top - current.getBoundingClientRect().top).toBe(1084)
    wrap.remove()
  })

  it('keeps the unused previous body white before the first page band', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 240,
      blankPageHeights: [],
      marginBottom: 96,
      marginTop: 96,
      marginLeft: 96,
      marginRight: 96,
    }

    const gap = makeGapEl(metrics, 'block')

    expect(gap.style.height).toBe(`${240 + 96 + GAP_BAND + 96}px`)
    expect(gap.style.background).toBe('var(--page-bg, var(--surface))')
    expect(bandTops(gap)).toEqual([336])
    expect(gap.querySelector<HTMLElement>('.page-gap-band')?.style.height).toBe(`${GAP_BAND}px`)
  })

  it('paints a complete parity blank sheet between two page bands', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 0,
      blankPageHeights: [1056],
      marginBottom: 0,
      marginTop: 0,
      marginLeft: 96,
      marginRight: 96,
    }

    const gap = makeGapEl(metrics, 'block')
    const tops = bandTops(gap)

    expect(gap.style.height).toBe(`${GAP_BAND + 1056 + GAP_BAND}px`)
    expect(tops).toEqual([0, GAP_BAND + 1056])
    expect(tops[1] - (tops[0] + GAP_BAND)).toBe(1056)
    expect(gap.querySelectorAll('.page-gap-band')).toHaveLength(2)
  })

  it('keeps a table-cell inline cut legal while painting the full physical gap', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 240,
      blankPageHeights: [1056],
      marginBottom: 96,
      marginTop: 96,
      marginLeft: 96,
      marginRight: 96,
    }
    const table = document.createElement('table')
    const tbody = document.createElement('tbody')
    const row = document.createElement('tr')
    const cell = document.createElement('td')
    const paragraph = document.createElement('p')
    const cut = makeGapEl(metrics, 'cut')
    paragraph.appendChild(cut)
    cell.appendChild(paragraph)
    row.appendChild(cell)
    tbody.appendChild(row)
    table.appendChild(tbody)
    document.body.appendChild(table)

    expect(cut.tagName).toBe('SPAN')
    expect(cut.parentElement).toBe(paragraph)
    expect(cut.closest('td')).toBe(cell)
    expect(cut.children).toHaveLength(0)
    expect(cut.querySelector('div')).toBeNull()
    expect(cut.style.height).toBe(`${240 + 96 + GAP_BAND + 1056 + GAP_BAND + 96}px`)
    expect(tbody.children).toHaveLength(1)
    expect(tbody.firstElementChild).toBe(row)
    table.remove()
  })

  it('renders multiple blank sheets with one following band per sheet', () => {
    const gap = makeGapEl(
      {
        bodyRemainder: 20,
        blankPageHeights: [800, 900],
        marginBottom: 30,
        marginTop: 40,
        marginLeft: 0,
        marginRight: 0,
      },
      'block',
    )

    expect(bandTops(gap)).toEqual([50, 50 + GAP_BAND + 800, 50 + GAP_BAND + 800 + GAP_BAND + 900])
    expect(gap.querySelectorAll('.page-gap-band')).toHaveLength(3)
  })

  it('selects previous footer/footnotes and next header without cloning blank-page content', () => {
    const calls: string[] = []
    const content = boundaryGapContent(
      { previousIndex: 0, nextIndex: 3, blankPageIndexes: [1, 2], anchor: 500 },
      {
        footerAt: (index) => {
          calls.push(`footer:${index}`)
          return `footer-${index}`
        },
        headerAt: (index) => {
          calls.push(`header:${index}`)
          return `header-${index}`
        },
        notesAt: (index) => {
          calls.push(`notes:${index}`)
          return [`note-${index}`]
        },
      },
    )

    expect(content).toEqual({
      footer: 'footer-0',
      header: 'header-3',
      notes: ['note-0'],
    })
    expect(calls).toEqual(['footer:0', 'header:3', 'notes:0'])
  })

  it('uses the same previous/next HF and footnote semantics for an ordinary boundary', () => {
    const content = boundaryGapContent(
      { previousIndex: 4, nextIndex: 5, blankPageIndexes: [], anchor: 900 },
      {
        footerAt: (index) => `footer-${index}`,
        headerAt: (index) => `header-${index}`,
        notesAt: (index) => [`note-${index}`],
      },
    )

    expect(content).toEqual({
      footer: 'footer-4',
      header: 'header-5',
      notes: ['note-4'],
    })
  })

  it('renders table/cut content in a paper-coordinate overlay and cleans it up', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 240,
      blankPageHeights: [1056],
      marginBottom: 160,
      marginTop: 96,
      marginLeft: 96,
      marginRight: 96,
    }
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    const paper = document.createElement('div')
    paper.className = 'doc-page ProseMirror'
    const marker = makeGapEl(metrics, 'cut')
    paper.appendChild(marker)
    wrap.appendChild(paper)
    document.body.appendChild(wrap)
    Object.defineProperty(paper, 'offsetWidth', { configurable: true, value: 816 })
    wrap.getBoundingClientRect = () => new DOMRect(100, 20, 816, 2000)
    paper.getBoundingClientRect = () => new DOMRect(100, 20, 816, 2000)
    marker.getBoundingClientRect = () => new DOMRect(340, 420, 0, 1676)
    const notes = document.createElement('div')
    const footer = document.createElement('div')
    const header = document.createElement('div')

    const overlay = renderPageGapOverlay(paper, marker, metrics, notes, [footer, header])

    expect(overlay.parentElement?.className).toBe('page-gap-overlay-host')
    expect(overlay.style.left).toBe('0px')
    expect(overlay.style.top).toBe('400px')
    expect(overlay.style.width).toBe('816px')
    expect(overlay.contains(notes)).toBe(true)
    expect(overlay.contains(footer)).toBe(true)
    expect(overlay.contains(header)).toBe(true)
    expect(notes.style.top).toBe('240px')
    expect(marker.children).toHaveLength(0)
    clearPageGapOverlays(paper)
    expect(wrap.querySelector('.page-gap-overlay-host')).toBeNull()
    wrap.remove()
  })

  it('masks the source table remainder and places a repeated header after the next-page top margin', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 240,
      blankPageHeights: [],
      marginBottom: 160,
      marginTop: 96,
      marginLeft: 96,
      marginRight: 96,
    }
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    const paper = document.createElement('div')
    paper.className = 'doc-page ProseMirror'
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const marker = makeGapEl(metrics, 'table', 48)
    body.appendChild(marker)
    paper.appendChild(table)
    wrap.appendChild(paper)
    document.body.appendChild(wrap)
    Object.defineProperty(paper, 'offsetWidth', { configurable: true, value: 816 })
    wrap.getBoundingClientRect = () => new DOMRect(100, 20, 816, 2000)
    paper.getBoundingClientRect = () => new DOMRect(100, 20, 816, 2000)
    table.getBoundingClientRect = () => new DOMRect(220, 120, 360, 600)
    marker.getBoundingClientRect = () => new DOMRect(220, 420, 360, 572)
    const repeatedHeader = document.createElement('table')
    repeatedHeader.style.height = '48px'
    repeatedHeader.getBoundingClientRect = () => new DOMRect(220, 0, 360, 64)
    repeatedHeader
      .appendChild(document.createElement('tbody'))
      .insertRow()
      .insertCell().textContent = 'Repeated heading'

    const overlay = renderPageGapOverlay(
      paper,
      marker,
      metrics,
      undefined,
      undefined,
      repeatedHeader,
    )

    const baseHeight = 240 + 160 + GAP_BAND + 96
    const surface = overlay.querySelector<HTMLElement>('.page-gap-paper-surface')
    const mask = overlay.querySelector<HTMLElement>('.page-gap-table-mask')
    expect(overlay.style.getPropertyValue('--gap-prev-white')).toBe('400px')
    expect(marker.style.height).toBe(`${baseHeight + 64}px`)
    expect(overlay.style.height).toBe(`${baseHeight + 64}px`)
    expect(surface?.style.height).toBe(`${baseHeight}px`)
    expect(mask?.style.left).toBe('118px')
    expect(mask?.style.width).toBe('364px')
    expect(mask?.style.height).toBe('var(--gap-prev-white)')
    expect(bandTops(surface!)).toEqual([400])
    expect(repeatedHeader.classList.contains('page-gap-table-header')).toBe(true)
    expect(repeatedHeader.style.left).toBe('120px')
    expect(repeatedHeader.style.top).toBe(`${baseHeight}px`)
    expect(repeatedHeader.style.width).toBe('360px')
    expect(marker.style.height).toBe(`${baseHeight + 64}px`)
    wrap.remove()
  })

  it('keeps a normalized table gap aligned with its continuation row across repeated overlay rebuilds', () => {
    const metrics: GapMetrics = {
      bodyRemainder: 240, blankPageHeights: [], marginBottom: 160,
      marginTop: 96, marginLeft: 96, marginRight: 96,
    }
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    const paper = document.createElement('div')
    paper.className = 'doc-page'
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const marker = makeGapEl(metrics, 'table', 48)
    const following = document.createElement('tr')
    following.insertCell().textContent = 'First continuation row'
    body.append(marker, following)
    paper.appendChild(table)
    wrap.appendChild(paper)
    document.body.appendChild(wrap)
    const repeated = document.createElement('table')
    repeated.style.height = '48px'
    // A wrapped header needs more than its planned height. The reservation must
    // grow once, not grow again with every view update.
    repeated.getBoundingClientRect = () => new DOMRect(0, Number.parseFloat(repeated.style.top), 360, 64)
    following.getBoundingClientRect = () => new DOMRect(0, Number.parseFloat(marker.style.height), 360, 24)
    const originalHeight = 240 + 160 + GAP_BAND + 96 + 64
    renderPageGapOverlay(paper, marker, metrics, undefined, undefined, repeated)
    expect(Number.parseFloat(marker.style.height)).toBe(originalHeight)
    // Physical page reconciliation adjusts the existing marker. Its metrics
    // descriptor remains unchanged, just as it does in the production plugin.
    marker.style.height = `${originalHeight - 10.5}px`
    for (let update = 0; update < 3; update += 1) {
      clearPageGapOverlays(paper)
      const overlay = renderPageGapOverlay(paper, marker, metrics, undefined, undefined, repeated)
      expect(repeated.getBoundingClientRect().bottom).toBeLessThanOrEqual(following.getBoundingClientRect().top)
      expect(Number.parseFloat(overlay.style.height)).toBe(originalHeight - 10.5)
      expect(Number.parseFloat(marker.style.height)).toBe(originalHeight - 10.5)
      expect(following.textContent).toBe('First continuation row')
    }
    wrap.remove()
  })

  const failedRowPositions: ReadonlyArray<
    readonly [string, (row: HTMLTableRowElement) => number | null]
  > = [
    [
      'posAtDOM throws',
      () => {
        throw new Error('detached row')
      },
    ],
    ['no docTableRow depth', () => null],
  ]

  it.each(failedRowPositions)('falls back to a cut gap when %s', (_label, rowPosition) => {
    const table = document.createElement('table')
    const row = document.createElement('tr')
    table.appendChild(document.createElement('tbody')).appendChild(row)
    table.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
    row.getBoundingClientRect = () => new DOMRect(0, 100, 400, 30)
    const pushed: PageGapSpec[] = []
    let shown = 0
    const metrics: GapMetrics = {
      bodyRemainder: 240,
      blankPageHeights: [],
      marginBottom: 160,
      marginTop: 96,
      marginLeft: 96,
      marginRight: 96,
    }
    const notes = document.createElement('div')
    const hfEls = [document.createElement('div'), document.createElement('div')]

    const didPush = pushTableBoundaryGap({
      blockEl: table,
      boundaryOffset: 100,
      factor: 1,
      rowPosition,
      cutPosition: () => 77,
      content: {
        metrics,
        notes,
        notesKey: 'notes-previous',
        hfEls,
        hfKey: 'footer-previous-header-next',
      },
      pushGap: (gap) => pushed.push(gap),
      markShown: () => {
        shown += 1
      },
    })

    expect(didPush).toBe(true)
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({
      kind: 'cut',
      pos: 77,
      notesKey: 'notes-previous',
      hfKey: 'footer-previous-header-next',
    })
    expect(pushed[0].metrics).toBe(metrics)
    expect(pushed[0].notes).toBe(notes)
    expect(pushed[0].hfEls).toBe(hfEls)
    expect(shown).toBe(1)
  })

  it('accepts document position zero as a valid cut fallback', () => {
    const table = document.createElement('table')
    const row = document.createElement('tr')
    table.appendChild(document.createElement('tbody')).appendChild(row)
    table.getBoundingClientRect = () => new DOMRect(0, 0, 240, 300)
    row.getBoundingClientRect = () => new DOMRect(0, 100, 240, 30)
    const gaps: PageGapSpec[] = []
    let shown = 0

    const didPush = pushTableBoundaryGap({
      blockEl: table,
      boundaryOffset: 100,
      factor: 1,
      rowPosition: () => null,
      cutPosition: () => 0,
      content: {
        metrics: {
          bodyRemainder: 240,
          blankPageHeights: [],
          marginBottom: 160,
          marginTop: 96,
          marginLeft: 96,
          marginRight: 96,
        },
      },
      pushGap: (gap) => gaps.push(gap),
      markShown: () => {
        shown += 1
      },
    })

    expect(didPush).toBe(true)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ kind: 'cut', pos: 0 })
    expect(shown).toBe(1)
  })

  it('pushes a resolved table row exactly once without evaluating the cut fallback', () => {
    const table = document.createElement('table')
    const row = document.createElement('tr')
    table.appendChild(document.createElement('tbody')).appendChild(row)
    table.getBoundingClientRect = () => new DOMRect(0, 0, 240, 300)
    row.getBoundingClientRect = () => new DOMRect(0, 100, 240, 30)
    const gaps: PageGapSpec[] = []
    let cutCalls = 0
    let shown = 0

    const didPush = pushTableBoundaryGap({
      blockEl: table,
      boundaryOffset: 100,
      factor: 1,
      rowPosition: () => 41,
      cutPosition: () => {
        cutCalls += 1
        return 77
      },
      content: {
        metrics: {
          bodyRemainder: 240,
          blankPageHeights: [],
          marginBottom: 160,
          marginTop: 96,
          marginLeft: 96,
          marginRight: 96,
        },
      },
      pushGap: (gap) => gaps.push(gap),
      markShown: () => {
        shown += 1
      },
    })

    expect(didPush).toBe(true)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ kind: 'table', pos: 41 })
    expect(cutCalls).toBe(0)
    expect(shown).toBe(1)
  })

  it('keeps App wired to the shared table resolver with complete physical-gap content', () => {
    // This is intentionally a narrow source-contract gate: rendering App just to reach
    // the debounced pagination closure is disproportionately expensive and less precise.
    const source = readFileSync(resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')
    const callStart = source.indexOf('pushTableBoundaryGap({')
    expect(callStart).toBeGreaterThan(0)
    const callContract = source.slice(callStart, callStart + 1_800)

    expect(callContract).toContain('metrics: notesMetrics')
    expect(callContract).toContain('...(notes ? { notes, notesKey } : {})')
    expect(callContract).toContain('...hfProps')
    expect(callContract).toContain('...tableHeaderProps')
    expect(callContract).toContain('pushGap: (gap) => gaps.push(gap)')
    expect(source).toContain('continuationTableHeader(')
    expect(source).toContain('nextSlice.repeatHeader')
    expect(source).toContain('tableRowFlags(sourceBlock.originalXml)')
    expect(source.indexOf('setPageGaps(', callStart)).toBeGreaterThan(callStart)
  })

  it('feeds the resolver fallback through setPageGaps and removes its sibling overlay on destroy', () => {
    const wrap = document.createElement('div')
    wrap.className = 'page-wrap'
    const mount = document.createElement('div')
    wrap.appendChild(mount)
    document.body.appendChild(wrap)
    const editor = new Editor({
      element: mount,
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            attrs: { docxIndex: 0 },
            content: [{ type: 'text', text: 'next table-cell line' }],
          },
        ],
      },
    })
    editor.view.dom.classList.add('doc-page')
    Object.defineProperty(editor.view.dom, 'offsetWidth', { configurable: true, value: 816 })
    const table = document.createElement('table')
    const row = document.createElement('tr')
    table.appendChild(document.createElement('tbody')).appendChild(row)
    table.getBoundingClientRect = () => new DOMRect(0, 0, 240, 300)
    row.getBoundingClientRect = () => new DOMRect(0, 100, 240, 30)
    const gaps: PageGapSpec[] = []
    const notes = document.createElement('div')
    const footer = document.createElement('div')
    const header = document.createElement('div')
    const tableHeader = document.createElement('table')
    tableHeader.style.height = '40px'

    pushTableBoundaryGap({
      blockEl: table,
      boundaryOffset: 100,
      factor: 1,
      rowPosition: () => null,
      cutPosition: () => 1,
      content: {
        metrics: {
          bodyRemainder: 240,
          blankPageHeights: [800],
          marginBottom: 160,
          marginTop: 96,
          marginLeft: 96,
          marginRight: 96,
        },
        notes,
        notesKey: 'notes-previous',
        hfEls: [footer, header],
        hfKey: 'footer-previous-header-next',
        tableHeader,
        tableHeaderKey: 'leading-1:40',
      },
      pushGap: (gap) => gaps.push(gap),
      markShown: () => {},
    })
    setPageGaps(editor.view, gaps)

    const marker = editor.view.dom.querySelector<HTMLElement>('.page-gap-cut')
    const overlay = wrap.querySelector<HTMLElement>('.page-gap-paper-overlay')
    expect(marker?.parentElement?.tagName).toBe('P')
    expect(marker?.children).toHaveLength(0)
    expect(overlay?.contains(notes)).toBe(true)
    expect(overlay?.contains(footer)).toBe(true)
    expect(overlay?.contains(header)).toBe(true)
    expect(overlay?.contains(tableHeader)).toBe(true)
    expect(overlay?.querySelectorAll('.page-gap-band')).toHaveLength(2)
    expect(marker?.style.height).toBe(`${240 + 160 + GAP_BAND + 800 + GAP_BAND + 96 + 40}px`)
    expect(marker?.dataset.pageGapOverlayId).toContain('leading-1:40-40')

    editor.destroy()
    expect(wrap.querySelector('.page-gap-overlay-host')).toBeNull()
    wrap.remove()
  })
})
