import { describe, expect, it, vi } from 'vitest'

let nextId = 800
let lastContents: FakeWebContents
const lifecycle: string[] = []

class FakeWebContents {
  id = nextId++
  mainFrame = { routingId: 1 }
  private listeners = new Map<string, () => void>()
  setWindowOpenHandler = vi.fn()
  loadURL = vi.fn(() => lifecycle.push('navigate'))
  loadFile = vi.fn(() => lifecycle.push('navigate'))
  send = vi.fn()
  isDestroyed = vi.fn(() => false)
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
    on: vi.fn(),
    whenReady: vi.fn(async () => undefined),
  },
  BrowserWindow: class {},
  Menu: { buildFromTemplate: vi.fn() },
  WebContentsView: class {
    webContents = (lastContents = new FakeWebContents())
  },
  dialog: {},
  shell: { openExternal: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
}))

import { workbenchSenders } from '@genoffice/office-runtime'
import { configureSheetsRuntime, createSheetsView } from '../src/main/sheets-main'

configureSheetsRuntime({
  preloadPath: 'sheets-preload.js',
  rendererFile: 'sheets-renderer.html',
  sidecarPath: 'xlsx-sidecar.exe',
})

describe('Sheets Workbench view factory', () => {
  it('binds before navigation, rejects disk fields, and denies its sender', () => {
    lifecycle.length = 0
    const beforeLoad = vi.fn(() => lifecycle.push('bind'))
    createSheetsView({
      partition: 'cata-office-sheets-test',
      hostMode: 'workbench',
      beforeLoad,
    })

    expect(lifecycle).toEqual(['bind', 'navigate'])
    expect(lastContents.loadFile).toHaveBeenCalledWith(
      'sheets-renderer.html',
      expect.objectContaining({
        query: expect.objectContaining({ host: 'workbench' }),
      }),
    )
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'sheets:test-disk'),
    ).toThrow('standalone disk operation')
    expect(() =>
      createSheetsView({
        partition: 'cata-office-sheets-path',
        hostMode: 'workbench',
        beforeLoad,
        openPath: 'C:\\owned.xlsx',
      } as never),
    ).toThrow('invalid fields')
    expect(() =>
      createSheetsView({
        partition: 'cata-office-sheets-missing',
        hostMode: 'workbench',
      } as never),
    ).toThrow('beforeLoad')

    lastContents.emit('destroyed')
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'sheets:test-disk'),
    ).not.toThrow()

    expect(() =>
      createSheetsView({
        partition: 'cata-office-sheets-bind-failure',
        hostMode: 'workbench',
        beforeLoad: () => {
          throw new Error('binding failed')
        },
      }),
    ).toThrow('binding failed')
    expect(lastContents.close).toHaveBeenCalledOnce()
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'sheets:test-disk'),
    ).not.toThrow()
  })
})
