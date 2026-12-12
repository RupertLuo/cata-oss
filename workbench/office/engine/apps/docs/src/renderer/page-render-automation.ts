export interface PageRenderAutomationDependencies {
  fontsReady: Promise<unknown>
  nextFrame(): Promise<void>
  viewport(): { width: number; height: number }
  imageWaitTimeoutMs: number
}

export interface PageRenderAutomationState {
  protocol_version: 1
  ready: boolean
  pages: Array<{ page: number; width: number; height: number }>
  diagnostic?: {
    phase: string
    frames: number
    stable_frames: number
    page_geometry: string
    flow_geometry: string
    content_identity: string
    changed: string
  }
}

export interface PreparedPageCapture {
  protocol_version: 1
  page: number
  rect: { x: number; y: number; width: number; height: number }
  viewport: { width: number; height: number }
}

export interface PageRenderAutomation {
  whenReady: Promise<void>
  getState(): PageRenderAutomationState
  preparePage(page: number): Promise<PreparedPageCapture>
  dispose(): void
}

interface PageRenderFailureTarget {
  __cataPageRendererFailure?: string
}

export function createLayoutRefreshBarrier(): {
  request(epoch: number): Promise<void>
  measured(epoch: number): void
  committed(epoch: number): void
  fail(epoch: number, error: Error): void
} {
  let pending:
    | {
        epoch: number
        measured: boolean
        resolve(): void
        reject(error: Error): void
      }
    | undefined
  return {
    request(epoch) {
      if (pending) throw new Error('page layout refresh is already pending')
      return new Promise<void>((resolve, reject) => {
        pending = { epoch, measured: false, resolve, reject }
      })
    },
    measured(epoch) {
      if (pending?.epoch === epoch) pending.measured = true
    },
    committed(epoch) {
      if (pending?.epoch !== epoch || !pending.measured) return
      const completed = pending
      pending = undefined
      completed.resolve()
    },
    fail(epoch, error) {
      if (pending?.epoch !== epoch) return
      const failed = pending
      pending = undefined
      failed.reject(error)
    },
  }
}

export function nextFrameWithFallback(
  requestFrame: (callback: () => void) => number,
  cancelFrame: (handle: number) => void,
  scheduleFallback: (callback: () => void, milliseconds: number) => number,
  cancelFallback: (handle: number) => void,
  fallbackMs = 50,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    let fallbackHandle: number | undefined
    const finish = (source: 'frame' | 'fallback') => {
      if (settled) return
      settled = true
      if (source === 'fallback') cancelFrame(frameHandle)
      if (source === 'frame' && fallbackHandle !== undefined) cancelFallback(fallbackHandle)
      resolve()
    }
    const frameHandle = requestFrame(() => finish('frame'))
    if (!settled) fallbackHandle = scheduleFallback(() => finish('fallback'), fallbackMs)
  })
}

export function rejectFailedPageRenderOpen(
  automation: boolean,
  loaded: boolean,
  target: PageRenderFailureTarget,
): boolean {
  if (!automation || loaded) return false
  target.__cataPageRendererFailure = 'document open failed'
  return true
}

export function recordPageRenderAutomationFailure(
  target: PageRenderFailureTarget,
  error: unknown,
): void {
  target.__cataPageRendererFailure = error instanceof Error ? error.message : String(error)
}

function defaultDependencies(): PageRenderAutomationDependencies {
  return {
    fontsReady: document.fonts?.ready ?? Promise.resolve(),
    nextFrame: () =>
      nextFrameWithFallback(
        (callback) => requestAnimationFrame(callback),
        (handle) => cancelAnimationFrame(handle),
        (callback, milliseconds) => window.setTimeout(callback, milliseconds),
        (handle) => window.clearTimeout(handle),
      ),
    viewport: () => ({ width: window.innerWidth, height: window.innerHeight }),
    imageWaitTimeoutMs: 10_000,
  }
}

function pagesOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('.pv-page')]
}

function geometryOf(root: HTMLElement) {
  return pagesOf(root).map((element, index) => {
    const bounds = element.getBoundingClientRect()
    return { page: index + 1, width: bounds.width, height: bounds.height }
  })
}

function geometrySignature(pages: ReturnType<typeof geometryOf>): string {
  return pages
    .map(({ page, width, height }) => `${page}:${width.toFixed(3)}x${height.toFixed(3)}`)
    .join('|')
}

function pageImages(root: HTMLElement): HTMLImageElement[] {
  return [...root.querySelectorAll<HTMLImageElement>('img')].filter(
    (image) => !image.classList.contains('ProseMirror-separator'),
  )
}

function hashString(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16)
}

function renderSignature(root: HTMLElement) {
  const pageGeometry = geometrySignature(geometryOf(root))
  const flowGeometry = [...root.querySelectorAll<HTMLElement>('.pv-clip, .pv-content')]
    .map((element, index) => {
      const bounds = element.getBoundingClientRect()
      return `${index}:${bounds.top.toFixed(3)}:${bounds.width.toFixed(3)}x${bounds.height.toFixed(3)}:${element.scrollWidth}x${element.scrollHeight}`
    })
    .join('|')
  const contentIdentity = pagesOf(root)
    .map((page, index) => {
      const images = pageImages(page)
        .map(
          (image) =>
            `${image.currentSrc || image.src}:${image.naturalWidth}x${image.naturalHeight}:${image.complete}`,
        )
        .join(',')
      return `${index}:${hashString(page.textContent ?? '')}:${hashString(images)}`
    })
    .join('|')
  return {
    value: `${pageGeometry}#${flowGeometry}#${contentIdentity}`,
    pageGeometry,
    flowGeometry,
    contentIdentity,
  }
}

async function waitForImages(root: HTMLElement, timeoutMs: number): Promise<void> {
  const images = pageImages(root).filter((image) => image.closest('.pv-page') !== null)
  await Promise.all(
    images.map(async (image) => {
      if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) return
      const source = (image.currentSrc || image.src).slice(0, 256)
      const diagnostic =
        `complete=${image.complete} natural=${image.naturalWidth}x${image.naturalHeight} ` +
        `source=${JSON.stringify(source)} html=${JSON.stringify(image.outerHTML.slice(0, 256))} ` +
        `parent=${JSON.stringify(image.parentElement?.outerHTML.slice(0, 512) ?? '')}`
      const ready =
        typeof image.decode === 'function'
          ? image.decode()
          : image.complete
            ? Promise.reject(new Error('page image failed to load'))
            : new Promise<void>((resolve, reject) => {
                image.addEventListener('load', () => resolve(), { once: true })
                image.addEventListener(
                  'error',
                  () => reject(new Error('page image failed to load')),
                  { once: true },
                )
              })
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`page image did not settle: ${diagnostic}`))
        }, timeoutMs)
      })
      try {
        await Promise.race([ready, timedOut])
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith('page image did not settle:')) throw error
        throw new Error(`page image failed to decode: ${diagnostic}: ${message}`)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }),
  )
}

export function installPageRenderAutomation(
  root: HTMLElement,
  dependencyOverrides?: PageRenderAutomationDependencies,
  refreshLayout?: () => Promise<void>,
): PageRenderAutomation {
  const dependencies = dependencyOverrides ?? defaultDependencies()
  let disposed = false
  const suppressedNodeSelections = new Set<HTMLElement>()
  const phaseState = (phase: string): PageRenderAutomationState => ({
    protocol_version: 1,
    ready: false,
    pages: [],
    diagnostic: {
      phase,
      frames: 0,
      stable_frames: 0,
      page_geometry: '0',
      flow_geometry: '0',
      content_identity: '0',
      changed: 'none',
    },
  })
  let state: PageRenderAutomationState = phaseState('waiting_fonts')

  const whenReady = (async () => {
    await dependencies.fontsReady
    state = phaseState('waiting_images_before_refresh')
    await waitForImages(root, dependencies.imageWaitTimeoutMs)
    if (refreshLayout) {
      state = phaseState('refreshing_layout')
      await refreshLayout()
      state = phaseState('waiting_images_after_refresh')
      await waitForImages(root, dependencies.imageWaitTimeoutMs)
    }
    state = phaseState('stabilizing')
    let previous = ''
    let previousParts: ReturnType<typeof renderSignature> | undefined
    let stableFrames = 0
    let frames = 0
    while (!disposed && stableFrames < 3) {
      await dependencies.nextFrame()
      frames += 1
      const pages = geometryOf(root)
      const valid = pages.length > 0 && pages.every(({ width, height }) => width > 0 && height > 0)
      const parts = valid ? renderSignature(root) : undefined
      const signature = parts?.value ?? ''
      if (signature && signature === previous) stableFrames += 1
      else stableFrames = signature ? 1 : 0
      if (parts) {
        const changed = previousParts
          ? [
              parts.pageGeometry === previousParts.pageGeometry ? '' : 'page_geometry',
              parts.flowGeometry === previousParts.flowGeometry ? '' : 'flow_geometry',
              parts.contentIdentity === previousParts.contentIdentity ? '' : 'content_identity',
            ]
              .filter(Boolean)
              .join(',') || 'none'
          : 'all'
        state = {
          protocol_version: 1,
          ready: false,
          pages: [],
          diagnostic: {
            phase: 'stabilizing',
            frames,
            stable_frames: stableFrames,
            page_geometry: hashString(parts.pageGeometry),
            flow_geometry: hashString(parts.flowGeometry),
            content_identity: hashString(parts.contentIdentity),
            changed,
          },
        }
      }
      previous = signature
      previousParts = parts
    }
    if (disposed) throw new Error('page render automation was disposed')
    state = { protocol_version: 1, ready: true, pages: geometryOf(root) }
  })()

  return {
    whenReady,
    getState: () => state,
    async preparePage(page: number) {
      await whenReady
      const pages = pagesOf(root)
      if (!Number.isSafeInteger(page) || page < 1 || page > pages.length) {
        throw new Error('page number is outside the rendered document')
      }
      root.classList.add('cata-page-render-prepared')
      pages.forEach((element, index) => {
        if (index + 1 === page) element.setAttribute('data-cata-capture-active', 'true')
        else element.removeAttribute('data-cata-capture-active')
      })
      root.ownerDocument.getSelection()?.removeAllRanges()
      for (const element of root.querySelectorAll<HTMLElement>('.ProseMirror-selectednode')) {
        element.classList.remove('ProseMirror-selectednode')
        suppressedNodeSelections.add(element)
      }
      await dependencies.nextFrame()
      await dependencies.nextFrame()

      const bounds = pages[page - 1].getBoundingClientRect()
      const x = Math.floor(bounds.left)
      const y = Math.floor(bounds.top)
      const right = Math.ceil(bounds.right)
      const bottom = Math.ceil(bounds.bottom)
      const viewport = dependencies.viewport()
      if (
        x < 0 ||
        y < 0 ||
        right > viewport.width ||
        bottom > viewport.height ||
        right <= x ||
        bottom <= y
      ) {
        throw new Error('page capture rectangle is outside the current viewport')
      }
      return {
        protocol_version: 1,
        page,
        rect: { x, y, width: right - x, height: bottom - y },
        viewport,
      }
    },
    dispose() {
      disposed = true
      root.classList.remove('cata-page-render-prepared')
      for (const page of pagesOf(root)) page.removeAttribute('data-cata-capture-active')
      for (const element of suppressedNodeSelections) {
        element.classList.add('ProseMirror-selectednode')
      }
      suppressedNodeSelections.clear()
    },
  }
}
