import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'
import type { CanvasPageBoundary } from '../pagination'

const key = new PluginKey<DecorationSet>('paginationGaps')
type OverlayDescriptor = {
  id: string
  metrics: GapMetrics
  notes?: HTMLElement
  hfEls?: HTMLElement[]
  tableHeader?: HTMLTableElement
}
const overlaysByView = new WeakMap<EditorView, OverlayDescriptor[]>()
// The marker survives overlay rebuilds and physical-page normalization. Remember
// its measured header reservation separately from the mutable gap body height.
const headerReservationByMarker = new WeakMap<HTMLElement, number>()

/**
 * Always-on pagination in the canvas: renders a "page gap" widget before each
 * page-leading block (previous page's unused body + bottom margin + gray band,
 * any physical blank sheets, then the next page's top margin). Decorations are
 * visual only; document content and saving are unaffected. Positions are driven
 * by App's pagination measurement; gaps map along transactions while editing and
 * are rebuilt wholesale after a debounce.
 */
export const PaginationGapsExtension = Extension.create({
  name: 'paginationGaps',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const next = tr.getMeta(key) as DecorationSet | undefined
            if (next) return next
            return set.map(tr.mapping, tr.doc)
          },
        },
        props: {
          decorations(state) {
            return key.getState(state)
          },
        },
        view(view) {
          return {
            update() {
              syncPageGapOverlays(view, overlaysByView.get(view) ?? [])
            },
            destroy() {
              overlaysByView.delete(view)
              clearPageGapOverlays(view.dom)
            },
          }
        },
      }),
    ]
  },
})

export interface GapMetrics {
  /** unused content-area height on the previous physical page */
  bodyRemainder: number
  /** full paper heights for parity pages grouped before the next DOM anchor */
  blankPageHeights: number[]
  marginTop: number
  marginBottom: number
  marginLeft: number
  marginRight: number
}

export function inlineGapMargins(
  base: Pick<GapMetrics, 'marginLeft' | 'marginRight'>,
  elementRect: Pick<DOMRect, 'left' | 'right'>,
  paperRect: Pick<DOMRect, 'left' | 'right'>,
  factor: number,
): Pick<GapMetrics, 'marginLeft' | 'marginRight'> {
  const safeFactor = factor > 0 ? factor : 1
  const leftFromPaper = (elementRect.left - paperRect.left) / safeFactor
  const rightFromPaper = (paperRect.right - elementRect.right) / safeFactor
  return {
    marginLeft: base.marginLeft + Math.max(0, leftFromPaper - base.marginLeft),
    marginRight: base.marginRight + Math.max(0, rightFromPaper - base.marginRight),
  }
}

/** height of the gray inter-page band inside a page gap */
export const GAP_BAND = 28

export function withFootnoteGapMetrics(m: GapMetrics, footnoteHeight: number): GapMetrics {
  return { ...m, marginBottom: m.marginBottom + footnoteHeight }
}

export function boundaryGapContent<TFooter, THeader, TNotes>(
  boundary: CanvasPageBoundary,
  content: {
    footerAt: (pageIndex: number) => TFooter
    headerAt: (pageIndex: number) => THeader
    notesAt: (pageIndex: number) => TNotes
  },
): { footer: TFooter; header: THeader; notes: TNotes } {
  return {
    footer: content.footerAt(boundary.previousIndex),
    header: content.headerAt(boundary.nextIndex),
    notes: content.notesAt(boundary.previousIndex),
  }
}

function appendGapBands(host: HTMLElement, m: GapMetrics): void {
  let top = m.bodyRemainder + m.marginBottom
  for (let i = 0; i <= m.blankPageHeights.length; i += 1) {
    const band = document.createElement('span')
    band.className = 'page-gap-band'
    band.style.top = `${top}px`
    band.style.height = `${GAP_BAND}px`
    host.appendChild(band)
    top += GAP_BAND + (m.blankPageHeights[i] ?? 0)
  }
}

function gapHeight(m: GapMetrics): number {
  const blankStackHeight = m.blankPageHeights.reduce(
    (height, pageHeight) => height + pageHeight + GAP_BAND,
    0,
  )
  return m.bodyRemainder + m.marginBottom + GAP_BAND + blankStackHeight + m.marginTop
}

function tableHeaderHeightOf(tableHeader?: HTMLTableElement): number {
  if (!tableHeader) return 0
  const styledHeight = Number.parseFloat(tableHeader.style.height)
  if (Number.isFinite(styledHeight) && styledHeight > 0) return styledHeight
  return Math.max(0, tableHeader.getBoundingClientRect().height)
}

const inheritedPaperProperties = [
  'color',
  'direction',
  'font-family',
  'font-feature-settings',
  'font-kerning',
  'font-optical-sizing',
  'font-size',
  'font-stretch',
  'font-style',
  'font-variant',
  'font-weight',
  'letter-spacing',
  'line-height',
  'text-align',
  'text-indent',
  'text-rendering',
  'text-transform',
  'word-spacing',
] as const

function inheritPaperTypography(paper: HTMLElement, overlay: HTMLElement): void {
  const computed = getComputedStyle(paper)
  for (const property of inheritedPaperProperties) {
    overlay.style.setProperty(property, computed.getPropertyValue(property))
  }
}

function attachSurfaceContents(
  surface: HTMLElement,
  metrics: GapMetrics,
  notes?: HTMLElement,
  hfEls?: HTMLElement[],
): void {
  if (notes) {
    notes.style.top = `${metrics.bodyRemainder}px`
    surface.appendChild(notes)
  }
  for (const hf of hfEls ?? []) surface.appendChild(hf)
}

function directGapSurface(element: HTMLElement): HTMLElement {
  return element.classList.contains('page-gap-inline-boundary')
    ? (element.querySelector<HTMLElement>('.page-gap-inline') ?? element)
    : element
}

export function makeGapEl(
  m: GapMetrics,
  kind: 'block' | 'inline' | 'table' | 'cut',
  tableHeaderHeight = 0,
): HTMLElement {
  const gap = document.createElement(kind === 'table' ? 'tr' : kind === 'cut' ? 'span' : 'div')
  gap.contentEditable = 'false'
  gap.style.height = `${gapHeight(m) + tableHeaderHeight}px`
  if (kind === 'cut') {
    gap.className = 'page-gap page-gap-inline page-gap-cut'
    return gap
  }
  if (kind === 'table') {
    // A real spanning cell is required here. Chromium's collapsed-border table
    // painting can leak the neighboring row's border/fill through a cell-less
    // display:table-row, leaving a colored remnant in the gray page gutter.
    gap.className = 'page-gap page-gap-inline page-gap-table'
    const cell = document.createElement('td')
    cell.colSpan = 1000
    cell.contentEditable = 'false'
    gap.appendChild(cell)
    return gap
  }
  gap.style.background = 'var(--page-bg, var(--surface))'
  gap.className = kind === 'inline' ? 'page-gap page-gap-inline' : 'page-gap'
  gap.style.marginLeft = `-${m.marginLeft}px`
  gap.style.marginRight = `-${m.marginRight}px`
  appendGapBands(gap, m)
  // inline-block (not block-level): avoids block-in-inline anonymous-box splitting,
  // which would re-apply text-indent/alignment on continuation lines and drift line
  // breaks; negative margins don't widen an inline-block, so width explicitly adds the bleed
  if (kind === 'inline') {
    gap.style.width = `calc(100% + ${m.marginLeft + m.marginRight}px)`
    const boundary = document.createElement('span')
    boundary.className = 'page-gap-inline-boundary'
    boundary.contentEditable = 'false'
    const lineBreak = document.createElement('br')
    lineBreak.setAttribute('aria-hidden', 'true')
    boundary.append(lineBreak, gap)
    return boundary
  }
  return gap
}

function overlayHostOf(paper: HTMLElement): HTMLElement {
  const wrap = paper.closest<HTMLElement>('.page-wrap')
  if (!wrap) throw new Error('Page gap overlay requires a .page-wrap ancestor')
  let host = Array.from(wrap.children).find((child) =>
    child.classList.contains('page-gap-overlay-host'),
  ) as HTMLElement | undefined
  if (!host) {
    host = document.createElement('div')
    host.className = 'page-gap-overlay-host'
    host.contentEditable = 'false'
    wrap.appendChild(host)
  }
  return host
}

export function paperRenderScale(paper: HTMLElement): number {
  const zoomRoot = paper.closest<HTMLElement>('.doc-zoom')
  const zoom = zoomRoot ? Number.parseFloat(getComputedStyle(zoomRoot).zoom) : 1
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}

export function renderPageGapOverlay(
  paper: HTMLElement,
  marker: HTMLElement,
  metrics: GapMetrics,
  notes?: HTMLElement,
  hfEls?: HTMLElement[],
  tableHeader?: HTMLTableElement,
): HTMLElement {
  const host = overlayHostOf(paper)
  const wrap = host.parentElement!
  const wrapRect = wrap.getBoundingClientRect()
  const paperRect = paper.getBoundingClientRect()
  const markerRect = marker.getBoundingClientRect()
  const scale = paperRenderScale(paper)
  const tableHeaderHeight = tableHeaderHeightOf(tableHeader)
  const markerHeight = Number.parseFloat(marker.style.height)
  const previousHeaderHeight = headerReservationByMarker.get(marker) ?? tableHeaderHeight
  // normalizePageGapBands corrects the in-flow marker, while editor view updates
  // rebuild its sibling overlay later. Painting the original metrics again would
  // cover the first continuation row with a taller, stale repeated header area.
  const baseHeight = Number.isFinite(markerHeight)
    ? Math.max(0, markerHeight - previousHeaderHeight)
    : gapHeight(metrics)
  const overlay = document.createElement('div')
  overlay.className = 'page-gap-paper-overlay'
  if (marker.dataset.pageGapOverlayId) {
    overlay.dataset.pageGapOverlayId = marker.dataset.pageGapOverlayId
  }
  overlay.contentEditable = 'false'
  inheritPaperTypography(paper, overlay)
  overlay.style.left = `${(paperRect.left - wrapRect.left) / scale}px`
  overlay.style.top = `${(markerRect.top - wrapRect.top) / scale}px`
  overlay.style.width = `${paper.offsetWidth || paperRect.width}px`
  overlay.style.height = `${baseHeight + tableHeaderHeight}px`
  overlay.style.setProperty('--gap-prev-white', `${metrics.bodyRemainder + metrics.marginBottom}px`)
  const surface = document.createElement('div')
  surface.className = 'page-gap-paper-surface'
  surface.style.height = `${baseHeight}px`
  const table = marker.closest<HTMLTableElement>('table')
  if (table) {
    const tableRect = table.getBoundingClientRect()
    const tableLeft = (tableRect.left - paperRect.left) / scale
    const tableWidth = tableRect.width / scale
    const mask = document.createElement('div')
    mask.className = 'page-gap-table-mask'
    mask.style.left = `${tableLeft - 2}px`
    mask.style.width = `${tableWidth + 4}px`
    mask.style.height = 'var(--gap-prev-white)'
    surface.appendChild(mask)
    if (tableHeader) {
      tableHeader.classList.add('page-gap-table-header')
      tableHeader.style.left = `${tableLeft}px`
      tableHeader.style.top = `${baseHeight}px`
      tableHeader.style.width = `${tableWidth}px`
    }
  }
  appendGapBands(surface, metrics)
  attachSurfaceContents(surface, metrics, notes, hfEls)
  overlay.appendChild(surface)
  if (tableHeader) overlay.appendChild(tableHeader)
  host.appendChild(overlay)
  let reservedHeaderHeight = tableHeaderHeight
  if (tableHeader) {
    const renderedHeight = Math.max(0, tableHeader.getBoundingClientRect().height / scale)
    reservedHeaderHeight = Math.max(tableHeaderHeight, renderedHeight)
  }
  marker.style.height = `${baseHeight + reservedHeaderHeight}px`
  overlay.style.height = `${baseHeight + reservedHeaderHeight}px`
  headerReservationByMarker.set(marker, reservedHeaderHeight)
  return overlay
}

export function clearPageGapOverlays(paper: HTMLElement): void {
  const wrap = paper.closest<HTMLElement>('.page-wrap')
  if (!wrap) return
  for (const child of Array.from(wrap.children)) {
    if (child.classList.contains('page-gap-overlay-host')) child.remove()
  }
}

/** Page gap anchor: el = top-level page-leading block (inserted before it); pos = document position at a mid-paragraph/mid-table break */
export type PageGapSpec = {
  metrics: GapMetrics
  /** Previous page's bottom footnote area (a ready-made positioned/sized element) and its content signature (change triggers rebuild) */
  notes?: HTMLElement
  notesKey?: string
  /** Previous page's footer / next page's header (ready-made positioned .page-gap-hf elements) and their content signature */
  hfEls?: HTMLElement[]
  hfKey?: string
  /** Read-only clone of the source table's leading header rows for a continuation page. */
  tableHeader?: HTMLTableElement
  tableHeaderKey?: string
} & ({ el: HTMLElement } | { pos: number; kind?: 'inline' | 'table' | 'cut' })

type PositionedGapContent = Pick<
  PageGapSpec,
  'metrics' | 'notes' | 'notesKey' | 'hfEls' | 'hfKey' | 'tableHeader' | 'tableHeaderKey'
>

export function pushTableBoundaryGap(args: {
  blockEl: HTMLElement
  boundaryOffset: number
  factor: number
  rowPosition: (row: HTMLTableRowElement) => number | null
  cutPosition: () => number | undefined
  content: PositionedGapContent
  pushGap: (gap: PageGapSpec) => void
  markShown: () => void
}): boolean {
  const { blockEl, boundaryOffset, factor, rowPosition, cutPosition, content, pushGap, markShown } =
    args
  const gapRects = Array.from(blockEl.querySelectorAll('.page-gap-inline')).map((gap) =>
    gap.getBoundingClientRect(),
  )
  const blockTop = blockEl.getBoundingClientRect().top
  for (const row of Array.from(blockEl.querySelectorAll('tr')).filter(
    (candidate) => !candidate.closest('.doc-nested-table'),
  )) {
    const rowTop = row.getBoundingClientRect().top
    const gapsAbove = gapRects.reduce((sum, gap) => (gap.top <= rowTop ? sum + gap.height : sum), 0)
    const offset = (rowTop - blockTop - gapsAbove) / factor
    if (Math.abs(offset - boundaryOffset) >= 1.5) continue
    let pos: number | null
    try {
      pos = rowPosition(row)
    } catch {
      pos = null
    }
    if (pos != null) {
      pushGap({ pos, kind: 'table', ...content })
      markShown()
      return true
    }
  }
  const pos = cutPosition()
  if (pos == null) return false
  pushGap({ pos, kind: 'cut', ...content })
  markShown()
  return true
}

function syncPageGapOverlays(view: EditorView, descriptors: OverlayDescriptor[]): void {
  const paper = view.dom
  clearPageGapOverlays(paper)
  if (descriptors.length === 0) return
  const markers = new Map(
    Array.from(paper.querySelectorAll<HTMLElement>('[data-page-gap-overlay-id]')).map((marker) => [
      marker.dataset.pageGapOverlayId!,
      marker,
    ]),
  )
  for (const descriptor of descriptors) {
    const marker = markers.get(descriptor.id)
    if (marker) {
      renderPageGapOverlay(
        paper,
        marker,
        descriptor.metrics,
        descriptor.notes,
        descriptor.hfEls,
        descriptor.tableHeader,
      )
    }
  }
}

/** Rebuild all page gaps (an empty list clears them); each gap carries its own margins (sections differ) */
export function setPageGaps(view: EditorView, gaps: PageGapSpec[], pageHeights?: number[]): void {
  const decos: Decoration[] = []
  const overlayDescriptors: OverlayDescriptor[] = []
  for (const gap of gaps) {
    const { metrics, notes, hfEls, tableHeader } = gap
    let pos: number
    let kind: 'block' | 'inline' | 'table' | 'cut'
    if ('el' in gap) {
      kind = 'block'
      try {
        const inside = view.posAtDOM(gap.el, 0)
        pos = view.state.doc.resolve(inside).before(1)
      } catch {
        continue
      }
    } else {
      pos = gap.pos
      kind = gap.kind ?? 'inline'
    }
    const mKey = `${metrics.bodyRemainder},${metrics.blankPageHeights.join('.')},${metrics.marginTop},${metrics.marginBottom},${metrics.marginLeft},${metrics.marginRight}`
    const tableHeaderHeight = tableHeaderHeightOf(tableHeader)
    const widgetKey = `page-gap-${kind[0]}-${pos}-${mKey}${gap.notesKey ? `-${gap.notesKey}` : ''}${gap.hfKey ? `-${gap.hfKey}` : ''}${gap.tableHeaderKey ? `-${gap.tableHeaderKey}-${tableHeaderHeight}` : ''}`
    const usesOverlay = kind === 'table' || kind === 'cut'
    if (usesOverlay) {
      overlayDescriptors.push({ id: widgetKey, metrics, notes, hfEls, tableHeader })
    }
    decos.push(
      Decoration.widget(
        pos,
        () => {
          const el = makeGapEl(metrics, kind, tableHeaderHeight)
          if (usesOverlay) el.dataset.pageGapOverlayId = widgetKey
          else attachSurfaceContents(directGapSurface(el), metrics, notes, hfEls)
          return el
        },
        {
          side: -1,
          key: widgetKey,
        },
      ),
    )
  }
  const next = DecorationSet.create(view.state.doc, decos)
  const prev = key.getState(view.state)
  overlaysByView.set(view, overlayDescriptors)
  if (!(prev && sameGaps(prev, next))) {
    view.dispatch(view.state.tr.setMeta(key, next).setMeta('addToHistory', false))
  }
  syncPageGapOverlays(view, overlayDescriptors)
  if (pageHeights && pageHeights.length > 1) normalizePageGapBands(view.dom, pageHeights)
}

/**
 * Reconcile DOM widget anchors (glyph tops / table-row boxes) with pagination's
 * line-box coordinates. Each gray band must be separated from the next by one
 * complete physical paper plus one band, regardless of which widget kind owns
 * the boundary. Corrections change only the owning gap's reserved height; gapless
 * document measurement subtracts that height again on the next pagination pass.
 */
export function normalizePageGapBands(paper: HTMLElement, pageHeights: number[]): void {
  const scale = paperRenderScale(paper)
  const bands = () =>
    Array.from(
      (paper.closest('.page-wrap') ?? paper).querySelectorAll<HTMLElement>('.page-gap-band'),
    ).sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)
  const ownerOf = (band: HTMLElement): HTMLElement | null => {
    const direct = band.closest<HTMLElement>('.page-gap')
    if (direct) return direct
    const id = band.closest<HTMLElement>('.page-gap-paper-overlay')?.dataset.pageGapOverlayId
    return id
      ? (Array.from(paper.querySelectorAll<HTMLElement>('[data-page-gap-overlay-id]')).find(
          (marker) => marker.dataset.pageGapOverlayId === id,
        ) ?? null)
      : null
  }
  const syncOverlayPositions = () => {
    const wrap = paper.closest<HTMLElement>('.page-wrap')
    if (!wrap) return
    const wrapTop = wrap.getBoundingClientRect().top
    for (const overlay of Array.from(
      wrap.querySelectorAll<HTMLElement>('.page-gap-paper-overlay[data-page-gap-overlay-id]'),
    )) {
      const id = overlay.dataset.pageGapOverlayId
      const marker = id
        ? Array.from(paper.querySelectorAll<HTMLElement>('[data-page-gap-overlay-id]')).find(
            (candidate) => candidate.dataset.pageGapOverlayId === id,
          )
        : undefined
      if (marker) overlay.style.top = `${(marker.getBoundingClientRect().top - wrapTop) / scale}px`
    }
  }
  const resizeOverlayForMarker = (marker: HTMLElement, correction: number) => {
    const id = marker.dataset.pageGapOverlayId
    const wrap = paper.closest<HTMLElement>('.page-wrap')
    if (!id || !wrap) return
    const overlay = Array.from(
      wrap.querySelectorAll<HTMLElement>('.page-gap-paper-overlay[data-page-gap-overlay-id]'),
    ).find((candidate) => candidate.dataset.pageGapOverlayId === id)
    if (!overlay) return
    for (const element of [
      overlay,
      overlay.querySelector<HTMLElement>('.page-gap-paper-surface'),
    ]) {
      if (!element) continue
      const height = Number.parseFloat(element.style.height)
      if (Number.isFinite(height)) element.style.height = `${Math.max(0, height + correction)}px`
    }
    const tableHeader = overlay.querySelector<HTMLElement>('.page-gap-table-header')
    if (tableHeader) {
      const top = Number.parseFloat(tableHeader.style.top)
      if (Number.isFinite(top)) tableHeader.style.top = `${Math.max(0, top + correction)}px`
    }
  }
  // Inline widgets participate in the surrounding line box: changing their
  // reserved height can move both the following content and the current band's
  // own line top. Re-measure to convergence instead of assuming a unit response.
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false
    for (let i = 0; i + 1 < pageHeights.length; i += 1) {
      const currentBands = bands()
      const current = currentBands[i]
      const next = currentBands[i + 1]
      if (!current || !next) break
      const owner = ownerOf(current)
      if (!owner || owner === ownerOf(next)) continue
      const actual =
        (next.getBoundingClientRect().top - current.getBoundingClientRect().top) / scale
      const expected = pageHeights[i + 1] + GAP_BAND
      const correction = expected - actual
      if (Math.abs(correction) <= 0.5) continue
      const reserved = Number.parseFloat(owner.style.height)
      if (!Number.isFinite(reserved)) continue
      owner.style.height = `${Math.max(0, reserved + correction)}px`
      resizeOverlayForMarker(owner, correction)
      // Table/cut paint lives in an absolutely positioned sibling. Moving an
      // earlier gap shifts its marker but not that sibling automatically; keep
      // the overlay tied to the marker before measuring the next correction.
      syncOverlayPositions()
      changed = true
    }
    if (!changed) break
  }
}

function sameGaps(a: DecorationSet, b: DecorationSet): boolean {
  const keyOf = (d: Decoration) => (d.spec as { key?: string }).key ?? ''
  const af = a.find()
  const bf = b.find()
  return (
    af.length === bf.length &&
    af.every((d, i) => d.from === bf[i].from && keyOf(d) === keyOf(bf[i]))
  )
}
