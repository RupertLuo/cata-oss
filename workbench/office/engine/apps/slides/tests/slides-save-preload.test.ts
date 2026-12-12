import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(async (_channel: string, options?: unknown) =>
    options === null
      ? {
          status: 'failed' as const,
          error: { code: 'IPC_VALIDATION_FAILED' as const },
        }
      : { status: 'canceled' as const },
  ),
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

let slidesApi: { save(options?: unknown): Promise<unknown> }

beforeAll(async () => {
  await import('../src/preload/index')
  const exposure = electron.exposeInMainWorld.mock.calls.find(([key]) => key === 'slidesApi')
  slidesApi = exposure?.[1] as typeof slidesApi
})

beforeEach(() => electron.invoke.mockClear())

function malformedOptions(): Array<[string, () => unknown]> {
  class SaveOptionsClass {
    overwriteExternal = true
  }
  const inherited = Object.create({ overwriteExternal: true }) as object
  const nonEnumerable = {}
  Object.defineProperty(nonEnumerable, 'overwriteExternal', {
    enumerable: false,
    value: true,
  })

  return [
    ['null', () => null],
    ['array', () => []],
    ['unknown key', () => ({ unexpected: true })],
    ['non-boolean overwrite', () => ({ overwriteExternal: 'yes' })],
    ['inherited overwrite', () => inherited],
    ['non-enumerable overwrite', () => nonEnumerable],
    ['Date instance', () => new Date(0)],
    ['class instance', () => new SaveOptionsClass()],
    ['symbol key', () => ({ [Symbol('overwriteExternal')]: true })],
    [
      'throwing ownKeys proxy',
      () =>
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('ownKeys trap escaped')
            },
          },
        ),
    ],
  ]
}

describe('Slides save preload bridge', () => {
  it('normalizes default save options and forwards explicit overwrite intent', async () => {
    await slidesApi.save()
    await slidesApi.save({ overwriteExternal: true })

    expect(electron.invoke).toHaveBeenNthCalledWith(1, 'slides:save', {
      overwriteExternal: false,
    })
    expect(electron.invoke).toHaveBeenNthCalledWith(2, 'slides:save', {
      overwriteExternal: true,
    })
  })

  it.each(malformedOptions())(
    'maps malformed %s options to structured IPC failure',
    async (_, make) => {
      await expect(slidesApi.save(make())).resolves.toMatchObject({
        status: 'failed',
        error: { code: 'IPC_VALIDATION_FAILED' },
      })
      expect(electron.invoke).toHaveBeenCalledOnce()
      expect(electron.invoke).toHaveBeenCalledWith('slides:save', null)
      expect(electron.invoke).not.toHaveBeenCalledWith(
        'slides:save',
        expect.objectContaining({ overwriteExternal: true }),
      )
    },
  )

  it('allows a null-prototype record with one own enumerable boolean', async () => {
    const options = Object.assign(Object.create(null) as object, { overwriteExternal: true })

    await slidesApi.save(options)

    expect(electron.invoke).toHaveBeenCalledWith('slides:save', { overwriteExternal: true })
  })
})
