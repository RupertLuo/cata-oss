import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  whenReady: vi.fn(async () => {}),
  createWindow: vi.fn(),
  capture: vi.fn(),
}))

vi.mock('electron', () => ({ app: { whenReady: mocks.whenReady } }))
vi.mock('../src/main/docs-main', () => ({ createDocsRenderWindow: mocks.createWindow }))
vi.mock('../src/main/document-page-capture', () => ({ captureDocumentPages: mocks.capture }))

import { createElectronDocumentPageCompositor } from '../src/main/document-page-renderer-electron'

class Emitter {
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()

  once(name: string, listener: (...args: unknown[]) => void): this {
    const once = (...args: unknown[]) => {
      this.removeListener(name, once)
      listener(...args)
    }
    return this.on(name, once)
  }

  on(name: string, listener: (...args: unknown[]) => void): this {
    const listeners = this.listeners.get(name) ?? new Set()
    listeners.add(listener)
    this.listeners.set(name, listeners)
    return this
  }

  removeListener(name: string, listener: (...args: unknown[]) => void): this {
    this.listeners.get(name)?.delete(listener)
    return this
  }

  emit(name: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(...args)
  }
}

function hiddenWindow() {
  const windowEvents = new Emitter()
  const contents = new Emitter() as Emitter & { isDestroyed(): boolean }
  contents.isDestroyed = () => false
  let destroyed = false
  return Object.assign(windowEvents, {
    webContents: contents,
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true
    }),
  })
}

beforeEach(() => {
  mocks.whenReady.mockClear()
  mocks.createWindow.mockReset()
  mocks.capture.mockReset()
})

describe('Electron document page compositor lifecycle', () => {
  it('creates one hidden Docs renderer, waits for load, captures and always destroys it', async () => {
    const window = hiddenWindow()
    const load = vi.fn(async () => {
      window.webContents.emit('did-finish-load')
    })
    mocks.createWindow.mockReturnValue({ window, load })
    mocks.capture.mockResolvedValue([{ page: 1, png: Buffer.from('png') }])
    const compositor = createElectronDocumentPageCompositor()

    const rendering = compositor.render('C:\\input.docx', new AbortController().signal)

    await expect(rendering).resolves.toEqual([{ page: 1, png: Buffer.from('png') }])
    expect(mocks.whenReady).toHaveBeenCalledOnce()
    expect(mocks.createWindow).toHaveBeenCalledWith('C:\\input.docx')
    expect(load).toHaveBeenCalledOnce()
    expect(mocks.capture).toHaveBeenCalledWith(window, expect.any(AbortSignal))
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'load failure',
      (window: ReturnType<typeof hiddenWindow>) =>
        window.webContents.emit('did-fail-load', {}, -3, 'failed'),
    ],
    [
      'renderer crash',
      (window: ReturnType<typeof hiddenWindow>) =>
        window.webContents.emit('render-process-gone', {}, { reason: 'crashed' }),
    ],
  ])('rejects %s and destroys the hidden window', async (_name, fail) => {
    const window = hiddenWindow()
    mocks.createWindow.mockReturnValue({ window, load: vi.fn(async () => new Promise(() => {})) })
    mocks.capture.mockImplementation(() => new Promise(() => {}))
    const rendering = createElectronDocumentPageCompositor().render(
      'C:\\input.docx',
      new AbortController().signal,
    )
    await Promise.resolve()
    fail(window)

    await expect(rendering).rejects.toThrow()
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('destroys the hidden renderer when the request signal is aborted', async () => {
    const window = hiddenWindow()
    mocks.createWindow.mockReturnValue({ window, load: vi.fn(async () => new Promise(() => {})) })
    mocks.capture.mockImplementation(() => new Promise(() => {}))
    const abort = new AbortController()
    const rendering = createElectronDocumentPageCompositor().render('C:\\input.docx', abort.signal)
    await Promise.resolve()
    window.webContents.emit('did-finish-load')
    abort.abort(new Error('timed out'))

    await expect(rendering).rejects.toThrow('timed out')
    expect(window.destroy).toHaveBeenCalledOnce()
  })
})
