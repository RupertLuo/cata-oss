import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(async () => null),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: electron.invoke,
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn(() => '') },
}))

interface WorkspaceApi {
  loadWorkspacePackage(bytes: Uint8Array): Promise<unknown>
  serializeWorkspacePackage(): Promise<Uint8Array | null>
  confirmWorkspaceSave(): Promise<void>
}

let slidesApi: WorkspaceApi

beforeAll(async () => {
  await import('../src/preload/index')
  const exposure = electron.exposeInMainWorld.mock.calls.find(([key]) => key === 'slidesApi')
  slidesApi = exposure?.[1] as WorkspaceApi
})

beforeEach(() => electron.invoke.mockClear())

describe('Slides workspace preload bridge', () => {
  it('copies package bytes before crossing the context-isolated boundary', async () => {
    const bytes = new Uint8Array([7, 8, 9])

    await slidesApi.loadWorkspacePackage(bytes)
    await slidesApi.serializeWorkspacePackage()
    await slidesApi.confirmWorkspaceSave()

    expect(electron.invoke).toHaveBeenNthCalledWith(
      1,
      'slides:workspace-load',
      expect.any(Uint8Array),
    )
    const forwarded = (electron.invoke.mock.calls as unknown[][])[0]?.[1]
    expect(forwarded).toEqual(bytes)
    expect(forwarded).not.toBe(bytes)
    expect(electron.invoke).toHaveBeenNthCalledWith(2, 'slides:workspace-serialize')
    expect(electron.invoke).toHaveBeenNthCalledWith(3, 'slides:workspace-confirm-save')
  })

  it.each([
    ['empty bytes', new Uint8Array()],
    ['plain array', [1, 2, 3]],
    ['null', null],
  ])('rejects malformed %s without invoking main', async (_label, input) => {
    await expect(slidesApi.loadWorkspacePackage(input as never)).rejects.toThrow(TypeError)
    expect(electron.invoke).not.toHaveBeenCalled()
  })
})
