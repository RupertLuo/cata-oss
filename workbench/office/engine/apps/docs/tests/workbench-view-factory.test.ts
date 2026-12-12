import { describe, expect, it, vi } from 'vitest'

let nextId = 700
let lastContents: FakeWebContents
const lifecycle: string[] = []

class FakeWebContents {
  id = nextId++
  private listeners = new Map<string, () => void>()
  setWindowOpenHandler = vi.fn()
  loadURL = vi.fn(() => lifecycle.push('navigate'))
  loadFile = vi.fn(() => lifecycle.push('navigate'))
  send = vi.fn()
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
import { configureDocsRuntime, createDocsView } from '../src/main/docs-main'

configureDocsRuntime({ preloadPath: 'docs-preload.js', rendererFile: 'docs-renderer.html' })

describe('Docs Workbench view factory', () => {
  it('binds before navigation, rejects disk ownership, and denies its sender', () => {
    lifecycle.length = 0
    const beforeLoad = vi.fn(() => lifecycle.push('bind'))
    createDocsView(undefined, {
      partition: 'cata-office-docs-test',
      hostMode: 'workbench',
      beforeLoad,
    })

    expect(lifecycle).toEqual(['bind', 'navigate'])
    expect(lastContents.loadFile).toHaveBeenCalledWith(
      'docs-renderer.html',
      expect.objectContaining({
        query: expect.objectContaining({ host: 'workbench' }),
      }),
    )
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'docs:test-disk'),
    ).toThrow('standalone disk operation')
    expect(() =>
      createDocsView('C:\\owned.docx', {
        partition: 'cata-office-docs-path',
        hostMode: 'workbench',
        beforeLoad,
      }),
    ).toThrow('openPath')
    expect(() =>
      createDocsView(undefined, {
        partition: 'temporary',
        hostMode: 'workbench',
        beforeLoad,
      }),
    ).toThrow('isolated')

    lastContents.emit('destroyed')
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'docs:test-disk'),
    ).not.toThrow()

    expect(() =>
      createDocsView(undefined, {
        partition: 'cata-office-docs-bind-failure',
        hostMode: 'workbench',
        beforeLoad: () => {
          throw new Error('binding failed')
        },
      }),
    ).toThrow('binding failed')
    expect(lastContents.close).toHaveBeenCalledOnce()
    expect(() =>
      workbenchSenders.assertStandaloneDiskAccess(lastContents.id, 'docs:test-disk'),
    ).not.toThrow()
  })
})
