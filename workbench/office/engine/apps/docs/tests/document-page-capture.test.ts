import { describe, expect, it, vi } from 'vitest'

import { captureDocumentPages, type PageCaptureWindow } from '../src/main/document-page-capture'

const PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function captureWindow(options: { badViewport?: boolean } = {}) {
  let statePolls = 0
  let viewport = { width: 0, height: 0 }
  const calls: string[] = []
  const window: PageCaptureWindow = {
    isDestroyed: () => false,
    setContentSize: vi.fn((width, height) => {
      viewport = { width, height }
      calls.push(`resize:${width}x${height}`)
    }),
    webContents: {
      setZoomFactor: vi.fn((factor) => calls.push(`zoom:${factor}`)),
      invalidate: vi.fn(() => calls.push('invalidate')),
      executeJavaScript: vi.fn(async (source: string) => {
        if (source.includes('getState')) {
          statePolls += 1
          return statePolls < 2
            ? { protocol_version: 1, ready: false, pages: [] }
            : {
                protocol_version: 1,
                ready: true,
                pages: [
                  { page: 1, width: 816.2, height: 1055.4 },
                  { page: 2, width: 1055.4, height: 816.2 },
                ],
              }
        }
        if (source.includes('requestAnimationFrame')) {
          calls.push('paint')
          return null
        }
        const page = source.includes('preparePage(1)') ? 1 : 2
        calls.push(`prepare:${page}`)
        return {
          protocol_version: 1,
          page,
          rect:
            page === 1
              ? { x: 0, y: 0, width: 817, height: 1056 }
              : { x: 0, y: 0, width: 1056, height: 817 },
          viewport: options.badViewport ? { width: 1, height: 1 } : viewport,
        }
      }),
      capturePage: vi.fn(async (rect) => {
        calls.push(`capture:${rect.width}x${rect.height}`)
        const png = rect.width === 817 ? PNG_1 : PNG_2
        return { isEmpty: () => false, toPNG: () => png }
      }),
    },
  }
  return { window, calls }
}

describe('hidden Electron page capture', () => {
  it('fixes zoom, resizes each mixed-size page into the viewport, prepares, then captures in order', async () => {
    const fake = captureWindow()
    const pages = await captureDocumentPages(fake.window, new AbortController().signal, {
      pollIntervalMs: 0,
    })

    expect(pages).toEqual([
      { page: 1, png: PNG_1 },
      { page: 2, png: PNG_2 },
    ])
    expect(fake.calls).toEqual([
      'zoom:1',
      'resize:817x1056',
      'prepare:1',
      'invalidate',
      'paint',
      'capture:817x1056',
      'resize:1056x817',
      'prepare:2',
      'invalidate',
      'paint',
      'capture:1056x817',
    ])
  })

  it('refuses a prepared rect that is not wholly contained in the resized viewport', async () => {
    const fake = captureWindow({ badViewport: true })
    await expect(
      captureDocumentPages(fake.window, new AbortController().signal, { pollIntervalMs: 0 }),
    ).rejects.toThrow('viewport')
    expect(fake.window.webContents.capturePage).not.toHaveBeenCalled()
  })

  it('rejects empty NativeImage captures', async () => {
    const fake = captureWindow()
    fake.window.webContents.capturePage = vi.fn(async () => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
    }))
    await expect(
      captureDocumentPages(fake.window, new AbortController().signal, { pollIntervalMs: 0 }),
    ).rejects.toThrow('empty')
  })

  it('rejects page-count and pixel budgets before allocating captures', async () => {
    const tooMany = captureWindow()
    await expect(
      captureDocumentPages(tooMany.window, new AbortController().signal, {
        pollIntervalMs: 0,
        maxPageCount: 1,
      }),
    ).rejects.toThrow('page limit')
    expect(tooMany.window.webContents.capturePage).not.toHaveBeenCalled()

    const tooManyPixels = captureWindow()
    await expect(
      captureDocumentPages(tooManyPixels.window, new AbortController().signal, {
        pollIntervalMs: 0,
        maxPagePixels: 100,
      }),
    ).rejects.toThrow('geometry')
    expect(tooManyPixels.window.webContents.capturePage).not.toHaveBeenCalled()
  })

  it('rejects per-page and aggregate PNG byte budgets', async () => {
    const perPage = captureWindow()
    await expect(
      captureDocumentPages(perPage.window, new AbortController().signal, {
        pollIntervalMs: 0,
        maxPngBytes: PNG_1.length - 1,
      }),
    ).rejects.toThrow('PNG byte limit')

    const aggregate = captureWindow()
    await expect(
      captureDocumentPages(aggregate.window, new AbortController().signal, {
        pollIntervalMs: 0,
        maxTotalPngBytes: PNG_1.length + PNG_2.length - 1,
      }),
    ).rejects.toThrow('document exceeded')
  })

  it('stops polling readiness immediately when the request is aborted', async () => {
    const abort = new AbortController()
    const fake = captureWindow()
    fake.window.webContents.executeJavaScript = vi.fn(async () => {
      abort.abort(new Error('cancelled'))
      return { protocol_version: 1, ready: false, pages: [] }
    })
    await expect(
      captureDocumentPages(fake.window, abort.signal, { pollIntervalMs: 0 }),
    ).rejects.toThrow('cancelled')
    expect(fake.window.webContents.capturePage).not.toHaveBeenCalled()
  })

  it('reports one bounded readiness diagnostic when stabilization is aborted', async () => {
    const abort = new AbortController()
    const reportDiagnostic = vi.fn()
    const fake = captureWindow()
    fake.window.webContents.executeJavaScript = vi.fn(async () => {
      abort.abort(new Error('timed out'))
      return {
        protocol_version: 1,
        ready: false,
        pages: [],
        diagnostic: {
          phase: 'stabilizing',
          frames: 42,
          stable_frames: 1,
          page_geometry: 'abc',
          flow_geometry: 'def',
          content_identity: '0123456789abcdef',
          changed: 'content_identity',
        },
      }
    })

    await expect(
      captureDocumentPages(fake.window, abort.signal, { pollIntervalMs: 0, reportDiagnostic }),
    ).rejects.toThrow('timed out')
    expect(reportDiagnostic).toHaveBeenCalledOnce()
    expect(reportDiagnostic).toHaveBeenCalledWith(
      'page-render readiness {"phase":"stabilizing","frames":42,"stable_frames":1,"page_geometry":"abc","flow_geometry":"def","content_identity":"0123456789abcdef","changed":"content_identity"}',
    )
  })

  it('surfaces a terminal document-open failure instead of capturing a blank page', async () => {
    const fake = captureWindow()
    fake.window.webContents.executeJavaScript = vi.fn(async (source: string) => {
      if (source.includes('__cataPageRendererFailure')) {
        return { failure: 'document open failed' }
      }
      return { protocol_version: 1, ready: true, pages: [{ page: 1, width: 816, height: 1056 }] }
    })

    await expect(
      captureDocumentPages(fake.window, new AbortController().signal, { pollIntervalMs: 0 }),
    ).rejects.toThrow('document open failed')
    expect(fake.window.webContents.capturePage).not.toHaveBeenCalled()
  })
})
