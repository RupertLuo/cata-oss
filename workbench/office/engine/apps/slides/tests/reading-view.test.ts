import { afterEach, expect, it, vi } from 'vitest'
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { RenderSlide } from '@genoffice/pptx-render'

vi.mock('../src/renderer/SlideThumb', () => ({ SlideThumb: ({ width }: { width: number }) => createElement('canvas', { 'data-raster-width': width }) }))
import { ReadingView } from '../src/renderer/ReadingView'

const slide = { widthPx: 1280, heightPx: 720, nodes: [] } as unknown as RenderSlide
const images = new Map()
const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
afterEach(() => { act(() => root?.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('zoom changes displayed size, fit restores it, and focused controls retain native keyboard handling', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(419)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
  const onPage = vi.fn(), onExit = vi.fn(), onScaleChange = vi.fn()
  function Harness() {
    const [manualZoom, onZoom] = useState<number | null>(null)
    return createElement(ReadingView, { slide, images, current: 0, total: 3, onPage, onExit,
      sourcePreview: true, manualZoom, onZoom, onScaleChange })
  }
  document.body.append(host); root = createRoot(host)
  act(() => root.render(createElement(Harness)))
  const surface = host.querySelector<HTMLElement>('.reading-slide')!
  const select = host.querySelector('select')!
  expect(surface.style.width).toBe('387px')
  act(() => { select.value = '1'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(surface.style.width).toBe('1280px')
  expect(onScaleChange).toHaveBeenLastCalledWith(1)
  const arrow = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  act(() => select.dispatchEvent(arrow))
  expect(arrow.defaultPrevented).toBe(false)
  expect(onPage).not.toHaveBeenCalled()
  act(() => surface.click())
  expect(onPage).not.toHaveBeenCalled()
  act(() => { select.value = 'fit'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(surface.style.width).toBe('387px')
  const next = [...host.querySelectorAll('.reading-navigation button')][1] as HTMLButtonElement
  act(() => next.click())
  expect(onPage).toHaveBeenCalledWith(1)
})
