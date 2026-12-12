import type { Rectangle } from 'electron'
import type { RenderedDocumentPage } from './document-page-renderer'

interface CaptureImage {
  isEmpty(): boolean
  toPNG(): Buffer
}

interface PageCaptureWebContents {
  setZoomFactor(factor: number): void
  invalidate(): void
  executeJavaScript(source: string): Promise<unknown>
  capturePage(rect: Rectangle): Promise<CaptureImage>
}

const WAIT_FOR_FRESH_PAINT = `new Promise((resolve) => {
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    resolve(null)
  }
  requestAnimationFrame(() => requestAnimationFrame(finish))
  setTimeout(finish, 100)
})`

export interface PageCaptureWindow {
  isDestroyed(): boolean
  setContentSize(width: number, height: number): void
  webContents: PageCaptureWebContents
}

interface CaptureOptions {
  pollIntervalMs?: number
  maxDimension?: number
  maxPageCount?: number
  maxPagePixels?: number
  maxTotalPixels?: number
  maxPngBytes?: number
  maxTotalPngBytes?: number
  reportDiagnostic?(message: string): void
}

function readinessDiagnostic(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.diagnostic)) return null
  const diagnostic = value.diagnostic
  const phase = diagnostic.phase
  const frames = diagnostic.frames
  const stableFrames = diagnostic.stable_frames
  const pageGeometry = diagnostic.page_geometry
  const flowGeometry = diagnostic.flow_geometry
  const contentIdentity = diagnostic.content_identity
  const changed = diagnostic.changed
  if (
    typeof phase !== 'string' ||
    ![
      'waiting_fonts',
      'waiting_images_before_refresh',
      'refreshing_layout',
      'waiting_images_after_refresh',
      'stabilizing',
    ].includes(phase) ||
    !Number.isSafeInteger(frames) ||
    !Number.isSafeInteger(stableFrames) ||
    typeof pageGeometry !== 'string' ||
    typeof flowGeometry !== 'string' ||
    typeof contentIdentity !== 'string' ||
    typeof changed !== 'string' ||
    !/^[a-f0-9]{1,16}$/.test(pageGeometry) ||
    !/^[a-f0-9]{1,16}$/.test(flowGeometry) ||
    !/^[a-f0-9]{1,16}$/.test(contentIdentity) ||
    !/^[a-z_,]{1,64}$/.test(changed)
  ) {
    return null
  }
  return `page-render readiness ${JSON.stringify({
    phase,
    frames,
    stable_frames: stableFrames,
    page_geometry: pageGeometry,
    flow_geometry: flowGeometry,
    content_identity: contentIdentity,
    changed,
  })}`
}

interface ReadyState {
  pages: Array<{ page: number; width: number; height: number }>
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('page rendering was aborted')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decodeReadyState(
  value: unknown,
  limits: {
    maxDimension: number
    maxPageCount: number
    maxPagePixels: number
    maxTotalPixels: number
  },
): ReadyState | null {
  if (!isRecord(value) || value.protocol_version !== 1 || value.ready !== true) return null
  if (!Array.isArray(value.pages) || value.pages.length === 0) {
    throw new Error('page renderer reported ready without pages')
  }
  if (value.pages.length > limits.maxPageCount) throw new Error('page renderer exceeded page limit')
  let totalPixels = 0
  const pages = value.pages.map((candidate, index) => {
    if (!isRecord(candidate)) throw new Error('page renderer returned a malformed page')
    const { page, width, height } = candidate
    if (
      page !== index + 1 ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      width > limits.maxDimension ||
      height > limits.maxDimension ||
      width * height > limits.maxPagePixels
    ) {
      throw new Error('page renderer returned invalid page geometry')
    }
    totalPixels += width * height
    if (totalPixels > limits.maxTotalPixels) throw new Error('page renderer exceeded pixel limit')
    return { page, width, height }
  })
  return { pages }
}

function decodePreparedPage(
  value: unknown,
  page: number,
  expectedViewport: { width: number; height: number },
): Rectangle {
  if (
    !isRecord(value) ||
    value.protocol_version !== 1 ||
    value.page !== page ||
    !isRecord(value.rect) ||
    !isRecord(value.viewport)
  ) {
    throw new Error('page renderer returned a malformed prepared capture')
  }
  const { x, y, width, height } = value.rect
  const viewportWidth = value.viewport.width
  const viewportHeight = value.viewport.height
  if (
    ![x, y, width, height, viewportWidth, viewportHeight].every(Number.isSafeInteger) ||
    viewportWidth !== expectedViewport.width ||
    viewportHeight !== expectedViewport.height ||
    (x as number) < 0 ||
    (y as number) < 0 ||
    (width as number) <= 0 ||
    (height as number) <= 0 ||
    (x as number) + (width as number) > viewportWidth ||
    (y as number) + (height as number) > viewportHeight
  ) {
    throw new Error('prepared page capture rectangle is outside the resized viewport')
  }
  return { x, y, width, height } as Rectangle
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  assertNotAborted(signal)
  if (milliseconds === 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(
        signal.reason instanceof Error ? signal.reason : new Error('page rendering was aborted'),
      )
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function captureDocumentPages(
  window: PageCaptureWindow,
  signal: AbortSignal,
  options: CaptureOptions = {},
): Promise<RenderedDocumentPage[]> {
  const pollIntervalMs = options.pollIntervalMs ?? 50
  const limits = {
    maxDimension: options.maxDimension ?? 8_192,
    maxPageCount: options.maxPageCount ?? 128,
    maxPagePixels: options.maxPagePixels ?? 25_000_000,
    maxTotalPixels: options.maxTotalPixels ?? 250_000_000,
  }
  const maxPngBytes = options.maxPngBytes ?? 32 * 1024 * 1024
  const maxTotalPngBytes = options.maxTotalPngBytes ?? 256 * 1024 * 1024
  window.webContents.setZoomFactor(1)

  let ready: ReadyState | null = null
  let lastProbe: unknown
  try {
    while (!ready) {
      assertNotAborted(signal)
      if (window.isDestroyed()) throw new Error('hidden page renderer window was destroyed')
      lastProbe = await window.webContents.executeJavaScript(`(() => {
          if (window.__cataPageRendererFailure) {
            return { failure: String(window.__cataPageRendererFailure) }
          }
          return window.__cataPageRenderer?.getState() ?? null
        })()`)
      if (isRecord(lastProbe) && typeof lastProbe.failure === 'string') {
        if (lastProbe.failure.length === 0 || lastProbe.failure.length > 4_096) {
          throw new Error('page renderer reported a malformed failure')
        }
        throw new Error(lastProbe.failure)
      }
      ready = decodeReadyState(lastProbe, limits)
      if (!ready) await abortableDelay(pollIntervalMs, signal)
    }
  } catch (error: unknown) {
    if (signal.aborted) {
      const diagnostic = readinessDiagnostic(lastProbe)
      if (diagnostic) {
        try {
          ;(options.reportDiagnostic ?? ((message) => process.stderr.write(`${message}\n`)))(
            diagnostic,
          )
        } catch {
          // Diagnostic output must never replace the closed renderer failure.
        }
      }
    }
    throw error
  }

  const captures: RenderedDocumentPage[] = []
  let totalPngBytes = 0
  for (const page of ready.pages) {
    assertNotAborted(signal)
    const viewport = { width: Math.ceil(page.width), height: Math.ceil(page.height) }
    window.setContentSize(viewport.width, viewport.height)
    const prepared = await window.webContents.executeJavaScript(
      `window.__cataPageRenderer?.preparePage(${page.page}) ?? null`,
    )
    assertNotAborted(signal)
    const captureRect = decodePreparedPage(prepared, page.page, viewport)
    // Chromium can otherwise reuse the previous compositor surface when the
    // hidden window keeps the same dimensions across adjacent pages. That
    // produced byte-identical page PNGs even though preparePage had switched
    // the active DOM page. Invalidation schedules a compositor update but does
    // not wait for it; cross two animation frames before capture so the newly
    // active page has reached the surface.
    window.webContents.invalidate()
    await window.webContents.executeJavaScript(WAIT_FOR_FRESH_PAINT)
    assertNotAborted(signal)
    const image = await window.webContents.capturePage(captureRect)
    if (image.isEmpty()) throw new Error(`page ${page.page} produced an empty capture`)
    const png = image.toPNG()
    if (png.length === 0) throw new Error(`page ${page.page} produced empty PNG bytes`)
    if (png.length > maxPngBytes) throw new Error(`page ${page.page} exceeded PNG byte limit`)
    totalPngBytes += png.length
    if (totalPngBytes > maxTotalPngBytes) throw new Error('document exceeded PNG byte limit')
    captures.push({ page: page.page, png })
  }
  return captures
}
