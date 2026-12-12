import { describe, expect, it, vi } from 'vitest'

import { registerSlidesSaveIpc } from '../src/main/slides-save-ipc'
import type { SlidesSaveHandlers } from '../src/main/slides-save-handlers'

describe('production Slides save IPC registration', () => {
  it('forwards default and explicit overwrite requests from the sender to the save handler', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener)
      }),
    }
    const handlers: SlidesSaveHandlers = {
      save: vi.fn(async () => ({ status: 'canceled' as const })),
      saveAs: vi.fn(async () => ({ status: 'canceled' as const })),
    }
    registerSlidesSaveIpc(ipc as never, handlers)
    const save = listeners.get('slides:save')!

    await save({ sender: { id: 17 } }, undefined)
    await save({ sender: { id: 17 } }, { overwriteExternal: true })

    expect(handlers.save).toHaveBeenNthCalledWith(1, 17, undefined)
    expect(handlers.save).toHaveBeenNthCalledWith(2, 17, { overwriteExternal: true })
  })

  it('keeps Save As on its separate path-only contract', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: (_channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(_channel, listener)
      },
    }
    const handlers: SlidesSaveHandlers = {
      save: vi.fn(async () => ({ status: 'canceled' as const })),
      saveAs: vi.fn(async () => ({ status: 'canceled' as const })),
    }
    registerSlidesSaveIpc(ipc as never, handlers)

    await listeners.get('slides:save-as')!({ sender: { id: 23 } }, 'copy.pptx')

    expect(handlers.saveAs).toHaveBeenCalledWith(23, 'copy.pptx')
    expect(handlers.save).not.toHaveBeenCalled()
  })

  it('checks sender disk authority before either save handler', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener)
      },
    }
    const handlers: SlidesSaveHandlers = {
      save: vi.fn(async () => ({ status: 'canceled' as const })),
      saveAs: vi.fn(async () => ({ status: 'canceled' as const })),
    }
    const assertStandalone = vi.fn(() => {
      throw new Error('standalone disk operation denied')
    })
    registerSlidesSaveIpc(ipc as never, handlers, assertStandalone)

    await expect(listeners.get('slides:save')!({ sender: { id: 41 } })).rejects.toThrow(
      'standalone disk operation denied',
    )
    await expect(
      listeners.get('slides:save-as')!({ sender: { id: 41 } }, 'copy.pptx'),
    ).rejects.toThrow('standalone disk operation denied')
    expect(assertStandalone).toHaveBeenNthCalledWith(1, 41, 'slides:save')
    expect(assertStandalone).toHaveBeenNthCalledWith(2, 41, 'slides:save-as')
    expect(handlers.save).not.toHaveBeenCalled()
    expect(handlers.saveAs).not.toHaveBeenCalled()
  })
})
