import { describe, expect, it, vi } from 'vitest'

import {
  createLayoutRefreshBarrier,
  installPageRenderAutomation,
  nextFrameWithFallback,
  recordPageRenderAutomationFailure,
  rejectFailedPageRenderOpen,
  type PageRenderAutomationDependencies,
} from '../src/renderer/page-render-automation'

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  }
}

function page(width: number, height: number): HTMLElement {
  const element = document.createElement('div')
  element.className = 'pv-page'
  element.getBoundingClientRect = vi.fn(() => rect(0, 0, width, height))
  return element
}

function preview(...pages: HTMLElement[]): HTMLElement {
  const root = document.createElement('div')
  root.className = 'pagination-preview cata-page-render-automation'
  const toolbar = document.createElement('div')
  toolbar.className = 'pv-toolbar'
  root.append(toolbar)
  const scroll = document.createElement('div')
  scroll.className = 'pv-scroll'
  scroll.append(...pages)
  root.append(scroll)
  document.body.append(root)
  return root
}

function dependencies(overrides: Partial<PageRenderAutomationDependencies> = {}) {
  return {
    fontsReady: Promise.resolve(),
    nextFrame: async () => {},
    viewport: () => ({ width: 900, height: 1200 }),
    imageWaitTimeoutMs: 10_000,
    ...overrides,
  }
}

describe('pagination preview page-render automation', () => {
  it('acknowledges refresh only after measurement and a following React commit', async () => {
    const barrier = createLayoutRefreshBarrier()
    const refreshed = barrier.request(1)
    let settled = false
    void refreshed.then(() => {
      settled = true
    })

    barrier.committed(1)
    barrier.measured(1)
    await Promise.resolve()
    expect(settled).toBe(false)

    barrier.committed(1)
    await refreshed
    expect(settled).toBe(true)
  })

  it('advances hidden-window stabilization when animation frames are suspended', async () => {
    let fallback!: () => void
    const cancelFrame = vi.fn()
    const frame = nextFrameWithFallback(
      vi.fn(() => 7),
      cancelFrame,
      (callback) => {
        fallback = callback
        return 9
      },
      vi.fn(),
    )

    fallback()
    await frame
    expect(cancelFrame).toHaveBeenCalledWith(7)
  })

  it('records a terminal open failure instead of allowing blank-document fallback', () => {
    const target: { __cataPageRendererFailure?: string } = {}
    expect(rejectFailedPageRenderOpen(true, false, target)).toBe(true)
    expect(target.__cataPageRendererFailure).toBe('document open failed')
    expect(rejectFailedPageRenderOpen(false, false, {})).toBe(false)
    expect(rejectFailedPageRenderOpen(true, true, {})).toBe(false)
  })

  it('records automation readiness failures for the hidden renderer poller', () => {
    const target: { __cataPageRendererFailure?: string } = {}

    recordPageRenderAutomationFailure(target, new Error('page image stalled'))

    expect(target.__cataPageRendererFailure).toBe('page image stalled')
  })

  it('does not report ready until fonts, images and three identical geometry frames settle', async () => {
    let releaseFonts!: () => void
    const fontsReady = new Promise<void>((resolve) => (releaseFonts = resolve))
    let releaseImage!: () => void
    const imageReady = new Promise<void>((resolve) => (releaseImage = resolve))
    const first = page(816, 1056)
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', { configurable: true, value: false })
    image.decode = vi.fn(() => imageReady)
    first.append(image)
    const root = preview(first)
    let frames = 0
    const automation = installPageRenderAutomation(
      root,
      dependencies({
        fontsReady,
        nextFrame: async () => {
          frames += 1
        },
      }),
    )

    expect(automation.getState()).toMatchObject({
      protocol_version: 1,
      ready: false,
      diagnostic: { phase: 'waiting_fonts' },
    })
    releaseFonts()
    await Promise.resolve()
    expect(automation.getState().ready).toBe(false)
    releaseImage()
    await automation.whenReady
    expect(frames).toBeGreaterThanOrEqual(3)
    expect(image.decode).toHaveBeenCalledOnce()
    expect(automation.getState()).toEqual({
      protocol_version: 1,
      ready: true,
      pages: [{ page: 1, width: 816, height: 1056 }],
    })
    automation.dispose()
    root.remove()
  })

  it('does not await decode again for an already complete page image', async () => {
    const first = page(816, 1056)
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', { configurable: true, value: true })
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 32 })
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 32 })
    image.decode = vi.fn(() => new Promise<void>(() => {}))
    first.append(image)
    const root = preview(first)
    const automation = installPageRenderAutomation(root, dependencies())

    await automation.whenReady

    expect(image.decode).not.toHaveBeenCalled()
    automation.dispose()
    root.remove()
  })

  it('fails a page image whose decode promise never settles within the image deadline', async () => {
    const first = page(816, 1056)
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', { configurable: true, value: false })
    image.src = 'data:image/png;base64,stalled'
    image.decode = vi.fn(() => new Promise<void>(() => {}))
    first.append(image)
    const root = preview(first)
    const automation = installPageRenderAutomation(
      root,
      dependencies({ imageWaitTimeoutMs: 1 }),
    )

    await expect(automation.whenReady).rejects.toThrow(
      'page image did not settle: complete=false natural=0x0',
    )
    automation.dispose()
    root.remove()
  })

  it('identifies the page image whose decode rejects', async () => {
    const first = page(816, 1056)
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', { configurable: true, value: false })
    image.src = 'https://example.test/broken.png'
    image.decode = vi.fn(async () => {
      throw new Error('decode failed')
    })
    first.append(image)
    const root = preview(first)
    const automation = installPageRenderAutomation(root, dependencies())

    await expect(automation.whenReady).rejects.toThrow(
      'page image failed to decode: complete=false natural=0x0 source="https://example.test/broken.png"',
    )
    automation.dispose()
    root.remove()
  })

  it('ignores ProseMirror cursor separator images in page clones', async () => {
    const first = page(816, 1056)
    const separator = document.createElement('img')
    separator.className = 'ProseMirror-separator'
    separator.decode = vi.fn(async () => {
      throw new Error('separator has no source image')
    })
    first.append(separator)
    const root = preview(first)
    const automation = installPageRenderAutomation(root, dependencies())

    await automation.whenReady

    expect(separator.decode).not.toHaveBeenCalled()
    automation.dispose()
    root.remove()
  })

  it('restarts stabilization when page geometry changes and preserves mixed page sizes in order', async () => {
    const first = page(816, 1056)
    const second = page(1056, 816)
    let frame = 0
    ;(first.getBoundingClientRect as ReturnType<typeof vi.fn>).mockImplementation(() => {
      frame += 1
      return rect(0, 0, frame < 3 ? 800 : 816, 1056)
    })
    const root = preview(first, second)
    const automation = installPageRenderAutomation(root, dependencies())

    await automation.whenReady

    expect(
      (first.getBoundingClientRect as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(3)
    expect(automation.getState().pages).toEqual([
      { page: 1, width: 816, height: 1056 },
      { page: 2, width: 1056, height: 816 },
    ])
    automation.dispose()
    root.remove()
  })

  it('refreshes pagination after assets and stabilizes clip geometry even when paper size is fixed', async () => {
    const first = page(816, 1056)
    const clip = document.createElement('div')
    clip.className = 'pv-clip'
    let clipReads = 0
    clip.getBoundingClientRect = vi.fn(() => {
      clipReads += 1
      return rect(0, 0, 600, clipReads < 3 ? 700 : 680)
    })
    first.append(clip)
    const root = preview(first)
    const refreshLayout = vi.fn(async () => {})
    const automation = installPageRenderAutomation(root, dependencies(), refreshLayout)

    await automation.whenReady

    expect(refreshLayout).toHaveBeenCalledOnce()
    expect(clipReads).toBeGreaterThan(3)
    automation.dispose()
    root.remove()
  })

  it('waits for images introduced by refresh and restarts stabilization when content changes', async () => {
    const first = page(816, 1056)
    const content = document.createElement('div')
    content.className = 'pv-content'
    content.textContent = 'before'
    first.append(content)
    const root = preview(first)
    let releaseRefreshedImage!: () => void
    const refreshedImageReady = new Promise<void>((resolve) => (releaseRefreshedImage = resolve))
    const refreshedImage = document.createElement('img')
    refreshedImage.decode = vi.fn(() => refreshedImageReady)
    let frames = 0
    const automation = installPageRenderAutomation(
      root,
      dependencies({
        nextFrame: async () => {
          frames += 1
          if (frames === 2) content.textContent = 'after'
        },
      }),
      async () => {
        first.append(refreshedImage)
      },
    )

    await vi.waitFor(() => expect(refreshedImage.decode).toHaveBeenCalledOnce())
    expect(automation.getState().ready).toBe(false)
    releaseRefreshedImage()
    await automation.whenReady

    expect(frames).toBeGreaterThanOrEqual(4)
    automation.dispose()
    root.remove()
  })

  it('exposes bounded component hashes while stabilization is still changing', async () => {
    const first = page(816, 1056)
    const content = document.createElement('div')
    content.className = 'pv-content'
    content.textContent = 'frame-0'
    first.append(content)
    const root = preview(first)
    let frames = 0
    let releaseFrame!: () => void
    const blockedFrame = new Promise<void>((resolve) => (releaseFrame = resolve))
    const automation = installPageRenderAutomation(
      root,
      dependencies({
        nextFrame: async () => {
          frames += 1
          if (frames === 4) await blockedFrame
          content.textContent = `frame-${frames}`
        },
      }),
    )

    await vi.waitFor(() => expect(frames).toBe(4))
    expect(automation.getState()).toMatchObject({
      protocol_version: 1,
      ready: false,
      diagnostic: {
        phase: 'stabilizing',
        frames: 3,
        stable_frames: 1,
        changed: 'content_identity',
      },
    })
    releaseFrame()
    automation.dispose()
    await expect(automation.whenReady).rejects.toThrow('disposed')
    root.remove()
  })

  it('prepares exactly one page and returns an outward-rounded rect wholly inside the viewport', async () => {
    const first = page(816.2, 1055.4)
    const second = page(612.1, 791.8)
    const pageNumber = document.createElement('div')
    pageNumber.className = 'pv-pageno'
    second.append(pageNumber)
    const selectedImage = document.createElement('div')
    selectedImage.className = 'doc-protected ProseMirror-selectednode'
    second.append(selectedImage)
    const root = preview(first, second)
    const toolbar = root.querySelector('.pv-toolbar') as HTMLElement
    toolbar.getBoundingClientRect = vi.fn(() => rect(0, 0, 900, 42))
    second.getBoundingClientRect = vi.fn(() => rect(0.2, 0.1, 612.1, 791.8))
    const automation = installPageRenderAutomation(
      root,
      dependencies({ viewport: () => ({ width: 613, height: 792 }) }),
    )
    await automation.whenReady

    const prepared = await automation.preparePage(2)

    expect(prepared).toEqual({
      protocol_version: 1,
      page: 2,
      rect: { x: 0, y: 0, width: 613, height: 792 },
      viewport: { width: 613, height: 792 },
    })
    expect(root.classList.contains('cata-page-render-prepared')).toBe(true)
    expect(first.hasAttribute('data-cata-capture-active')).toBe(false)
    expect(second.getAttribute('data-cata-capture-active')).toBe('true')
    expect(selectedImage.classList.contains('ProseMirror-selectednode')).toBe(false)
    expect(prepared.rect.y).toBeGreaterThanOrEqual(toolbar.getBoundingClientRect().bottom - 42)
    expect(pageNumber.closest('[data-cata-capture-active="true"]')).toBe(second)
    automation.dispose()
    expect(selectedImage.classList.contains('ProseMirror-selectednode')).toBe(true)
    root.remove()
  })

  it('refuses capture rectangles outside the current viewport and invalid page numbers', async () => {
    const first = page(816, 1056)
    first.getBoundingClientRect = vi.fn(() => rect(-1, 0, 816, 1056))
    const root = preview(first)
    const automation = installPageRenderAutomation(
      root,
      dependencies({ viewport: () => ({ width: 816, height: 1056 }) }),
    )
    await automation.whenReady

    await expect(automation.preparePage(0)).rejects.toThrow('page')
    await expect(automation.preparePage(1)).rejects.toThrow('viewport')
    automation.dispose()
    root.remove()
  })
})
