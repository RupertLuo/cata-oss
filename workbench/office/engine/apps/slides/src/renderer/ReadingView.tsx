import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type Konva from 'konva'
import type { RenderSlide } from '@genoffice/pptx-render'
import { SlideThumb } from './SlideThumb'
import { readingLayout } from './reading-layout'
import { useI18n } from './i18n/locale'

export function ReadingView({ slide, images, current, total, onPage, onExit, sourcePreview, sourceElementId, sourceRequest, manualZoom, onZoom, onScaleChange }: {
  slide: RenderSlide
  images: Map<string, HTMLImageElement>
  current: number
  total: number
  onPage(page: number): void
  onExit(): void
  sourcePreview: boolean
  sourceElementId?: string
  sourceRequest?: object | null
  manualZoom: number | null
  onZoom(zoom: number | null): void
  onScaleChange(zoom: number): void
}) {
  const { t } = useI18n()
  const viewportRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<Konva.Stage | null>(null)
  const bindStage = useCallback((stage: Konva.Stage | null) => { stageRef.current = stage }, [])
  const [viewport, setViewport] = useState({ w: 1, h: 1 })
  const layout = readingLayout(slide.widthPx, slide.heightPx, viewport, manualZoom, window.devicePixelRatio)

  useLayoutEffect(() => { onScaleChange(layout.zoom) }, [layout.zoom, onScaleChange])

  useLayoutEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const measure = () => setViewport(old => old.w === el.clientWidth && old.h === el.clientHeight
      ? old : { w: el.clientWidth, h: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const locateSource = useCallback(() => {
    const viewport = viewportRef.current, surface = surfaceRef.current, stage = stageRef.current
    if (!viewport || !surface || !stage || !sourceElementId) return
    const mark = stage.findOne('.source-evidence-outline')
    if (!mark) return
    const bounds = mark.getClientRect({ relativeTo: stage })
    const base = surface.getBoundingClientRect(), frame = viewport.getBoundingClientRect()
    viewport.scrollLeft += base.left - frame.left + (bounds.x + bounds.width / 2) * layout.cssScale - viewport.clientWidth / 2
    viewport.scrollTop += base.top - frame.top + (bounds.y + bounds.height / 2) * layout.cssScale - viewport.clientHeight / 2
  }, [sourceElementId, layout.cssScale])

  // Citation/zoom changes reposition only this viewport. Scrolling itself never runs
  // this effect, and repeated citations keep the existing slide, zoom and file session.
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(locateSource)
    return () => cancelAnimationFrame(frame)
  }, [sourceRequest, slide, layout.zoom, viewport.w, viewport.h, locateSource])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('button,input,select,textarea,[contenteditable="true"]')) return
      if (e.key === 'Escape') { e.preventDefault(); onExit(); return }
      // When enlarged, the navigation keys scroll the page through native overflow.
      if (layout.zoom > layout.fit + 0.001) return
      const delta = ['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(e.key) ? 1
        : ['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key) ? -1 : 0
      if (delta) { e.preventDefault(); onPage(Math.max(0, Math.min(total - 1, current + delta))) }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [layout.zoom, layout.fit, current, total, onPage, onExit])

  return <div className="reading-view">
    <div className="reading-bar" role="toolbar" aria-label={t('ribbonGroupZoom')}>
      <button aria-label={t('ribbonZoomOut')} disabled={layout.zoom <= 0.1} onClick={() => onZoom(Math.max(0.1, layout.zoom / 1.25))}>−</button>
      <select aria-label={t('ribbonGroupZoom')} value={manualZoom === null ? 'fit' : String(manualZoom)}
        onChange={e => onZoom(e.target.value === 'fit' ? null : Number(e.target.value))}>
        <option value="fit">{t('ribbonFitWindow')}</option>
        {[0.25, 0.5, 0.75, 1, 1.5, 2, 3].map(zoom => <option key={zoom} value={zoom}>{zoom * 100}%</option>)}
        {manualZoom !== null && ![0.25, 0.5, 0.75, 1, 1.5, 2, 3].includes(manualZoom)
          ? <option value={manualZoom}>{Math.round(manualZoom * 100)}%</option> : null}
      </select>
      <button aria-label={t('ribbonZoomIn')} disabled={layout.zoom >= 3} onClick={() => onZoom(Math.min(3, layout.zoom * 1.25))}>+</button>
      {sourceElementId ? <button onClick={locateSource}>{t('appReadingLocateCitation')}</button> : null}
    </div>
    <div className="reading-viewport" ref={viewportRef} tabIndex={0}>
      <div className="reading-page-space" style={{ minWidth: layout.width + 32, minHeight: layout.height + 32 }}>
        <div className="reading-slide" ref={surfaceRef} style={{ width: layout.width, height: layout.height, cursor: sourcePreview ? 'default' : undefined }}
          title={sourcePreview ? undefined : t('appReadingSlideTitle')}
          onClick={sourcePreview ? undefined : () => onPage(Math.min(current + 1, total - 1))}>
          <div style={{ width: layout.rasterWidth, transform: `scale(${layout.cssScale})`, transformOrigin: 'top left' }}>
            <SlideThumb slide={slide} images={images} width={layout.rasterWidth} stageRef={bindStage} sourceElementId={sourceElementId} />
          </div>
        </div>
      </div>
    </div>
    <div className="reading-bar reading-navigation">
      <button disabled={current === 0} onClick={() => onPage(current - 1)}>{t('appReadingPrev')}</button>
      <span className="reading-page">{current + 1} / {total}</span>
      <button disabled={current === total - 1} onClick={() => onPage(current + 1)}>{t('appReadingNext')}</button>
      <button className="reading-exit" onClick={onExit}>{t('appReadingExit')}</button>
    </div>
  </div>
}
