import { describe, expect, it, vi } from 'vitest'

let nextId = 900
let lastContents: FakeWebContents
const lifecycle: string[] = []

class FakeWebContents {
  id = nextId++
  private listeners = new Map<string, () => void>()
  loadURL = vi.fn(() => lifecycle.push('navigate'))
  loadFile = vi.fn(() => lifecycle.push('navigate'))
  setWindowOpenHandler = vi.fn()
  send = vi.fn()
  isDestroyed = vi.fn(() => false)
  getOSProcessId = vi.fn(() => 123)
  close = vi.fn(() => this.emit('destroyed'))
  on = vi.fn((event: string, listener: () => void) => {
    this.listeners.set(event, listener)
  })
  once = vi.fn((event: string, listener: () => void) => {
    this.listeners.set(event, listener)
  })
  emit(event: string): void {
    this.listeners.get(event)?.()
  }
}

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: vi.fn(() => 'C:\\cata-test'),
    getAppPath: vi.fn(() => 'C:\\cata-test'),
    on: vi.fn(),
    whenReady: vi.fn(async () => undefined),
    commandLine: { appendSwitch: vi.fn() },
  },
  BrowserWindow: class {
    static getFocusedWindow = vi.fn(() => null)
  },
  Menu: { buildFromTemplate: vi.fn() },
  WebContentsView: class {
    webContents = (lastContents = new FakeWebContents())
    setBackgroundColor = vi.fn()
  },
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  nativeImage: {},
  session: { defaultSession: {} },
  shell: { openExternal: vi.fn() },
  webContents: { fromId: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
}))

vi.mock('../src/main/shaped-metrics', () => ({
  refineComplexWidths: vi.fn(),
  shapedMetricsReady: Promise.resolve(),
}))

import { workbenchSenders } from '@genoffice/office-runtime'
import { configureSlidesRuntime, createSlidesView } from '../src/main/slides-main'

configureSlidesRuntime({
  preloadPath: 'slides-preload.js',
  rendererFilePath: 'slides-renderer.html',
})

describe('Slides Workbench view factory', () => {
  it('binds before navigation, rejects disk/restart ownership, and denies its sender', () => {
    lifecycle.length = 0
    const beforeLoad = vi.fn(() => lifecycle.push('bind'))
    createSlidesView(null, {
      partition: 'cata-office-slides-test',
      hostMode: 'workbench',
      beforeLoad,
    })

    expect(lifecycle).toEqual(['bind', 'navigate'])
    expect(lastContents.loadFile).toHaveBeenCalledWith(
      'slides-renderer.html',
      expect.objectContaining({
        query: expect.objectContaining({ host: 'workbench' }),
      }),
    )
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'slides:test-disk'),
    ).toThrow('standalone disk operation')
    expect(() =>
      createSlidesView('C:\\owned.pptx', {
        partition: 'cata-office-slides-path',
        hostMode: 'workbench',
        beforeLoad,
      }),
    ).toThrow('openPath or restart binding')
    expect(() =>
      createSlidesView(null, {
        partition: 'cata-office-slides-restart',
        hostMode: 'workbench',
        beforeLoad,
        restartFromWebContentsId: 41,
      }),
    ).toThrow('invalid fields')

    lastContents.emit('destroyed')
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'slides:test-disk'),
    ).not.toThrow()

    expect(() =>
      createSlidesView(null, {
        partition: 'cata-office-slides-bind-failure',
        hostMode: 'workbench',
        beforeLoad: () => {
          throw new Error('binding failed')
        },
      }),
    ).toThrow('binding failed')
    expect(lastContents.close).toHaveBeenCalledOnce()
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'slides:test-disk'),
    ).not.toThrow()
  })
})
