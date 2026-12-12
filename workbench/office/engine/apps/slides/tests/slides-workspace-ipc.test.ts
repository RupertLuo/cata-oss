import { describe, expect, it, vi } from 'vitest'

import { registerSlidesWorkspaceIpc } from '../src/main/slides-workspace-ipc'

describe('Slides workspace IPC registration', () => {
  it('forwards Host-owned package operations only after validating the Workbench sender', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener)
      }),
    }
    const serialized = new Uint8Array([1, 2, 3])
    const handlers = {
      assertWorkspaceSender: vi.fn(),
      load: vi.fn(async () => null),
      serialize: vi.fn(async () => serialized),
      confirmSave: vi.fn(async () => undefined),
    }

    registerSlidesWorkspaceIpc(ipc as never, handlers)

    const input = new Uint8Array([4, 5, 6])
    await listeners.get('slides:workspace-load')!({ sender: { id: 41 } }, input)
    await expect(
      listeners.get('slides:workspace-serialize')!({ sender: { id: 42 } }),
    ).resolves.toBe(serialized)
    await listeners.get('slides:workspace-confirm-save')!({ sender: { id: 43 } })

    expect(handlers.assertWorkspaceSender).toHaveBeenNthCalledWith(1, 41)
    expect(handlers.assertWorkspaceSender).toHaveBeenNthCalledWith(2, 42)
    expect(handlers.assertWorkspaceSender).toHaveBeenNthCalledWith(3, 43)
    expect(handlers.load).toHaveBeenCalledWith(41, expect.any(Uint8Array))
    const forwarded = (handlers.load.mock.calls as unknown[][])[0]?.[1]
    expect(forwarded).toEqual(input)
    expect(forwarded).not.toBe(input)
    expect(handlers.serialize).toHaveBeenCalledWith(42)
    expect(handlers.confirmSave).toHaveBeenCalledWith(43)
  })

  it.each([
    ['empty bytes', new Uint8Array()],
    ['plain array', [1, 2, 3]],
    ['array buffer', new Uint8Array([1]).buffer],
    ['null', null],
  ])('rejects malformed %s before the model handler', async (_label, input) => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener)
      },
    }
    const handlers = {
      assertWorkspaceSender: vi.fn(),
      load: vi.fn(async () => null),
      serialize: vi.fn(async () => null),
      confirmSave: vi.fn(async () => undefined),
    }
    registerSlidesWorkspaceIpc(ipc as never, handlers)

    await expect(
      listeners.get('slides:workspace-load')!({ sender: { id: 9 } }, input),
    ).rejects.toThrow(TypeError)
    expect(handlers.load).not.toHaveBeenCalled()
  })

  it('does not call a model handler for a non-Workbench sender', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const ipc = {
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener)
      },
    }
    const handlers = {
      assertWorkspaceSender: vi.fn(() => {
        throw new Error('workspace package operation requires a Workbench renderer')
      }),
      load: vi.fn(async () => null),
      serialize: vi.fn(async () => null),
      confirmSave: vi.fn(async () => undefined),
    }
    registerSlidesWorkspaceIpc(ipc as never, handlers)

    await expect(
      listeners.get('slides:workspace-load')!({ sender: { id: 9 } }, new Uint8Array([1])),
    ).rejects.toThrow('Workbench renderer')
    expect(handlers.load).not.toHaveBeenCalled()
  })
})
