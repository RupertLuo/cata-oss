import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import * as sharedIpc from '../src/shared/ipc'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  send: vi.fn(),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: vi.fn(async () => ({ status: 'canceled' as const })),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: electron.send,
  },
  webUtils: { getPathForFile: vi.fn(() => '') },
}))

type SessionStateParser = (input: unknown) => {
  dirty: boolean
  readOnly: boolean
  filePath?: string
}

let slidesApi: Record<string, unknown>

beforeAll(async () => {
  await import('../src/preload/index')
  slidesApi = electron.exposeInMainWorld.mock.calls.find(
    ([key]) => key === 'slidesApi',
  )?.[1] as Record<string, unknown>
})

beforeEach(() => electron.send.mockClear())

describe('Slides session-state contract', () => {
  it('keeps the sandboxed preload free of unsupported Node builtins', () => {
    const preloadSource = readFileSync(join(process.cwd(), 'src/preload/index.ts'), 'utf8')
    const mainSource = readFileSync(join(process.cwd(), 'src/main/slides-main.ts'), 'utf8')
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      scripts?: { build?: string }
    }
    const createViewSource = mainSource.slice(
      mainSource.indexOf('export function createSlidesView'),
    )
    const nodeImports = [...preloadSource.matchAll(/from ['"](node:[^'"]+)['"]/g)].map(
      ([, specifier]) => specifier,
    )

    expect(nodeImports).toEqual([])
    expect(createViewSource).toMatch(/sandbox:\s*true/)
    expect(packageJson.scripts?.build).toContain('check-sandbox-preload-bundle.cjs')
  })

  it.each([
    ['Windows', 'C:\\decks\\readonly.pptx', 'EACCES'],
    ['macOS', '/Users/me/decks/readonly.pptx', 'EPERM'],
  ])('derives %s read-only state only from an explicit write denial', async (_os, path, code) => {
    const fileAccess = await import('../src/main/slides-readonly').catch(() => null)
    expect(fileAccess).not.toBeNull()
    if (!fileAccess) return

    await expect(
      fileAccess.detectSlidesReadOnly(
        path,
        vi.fn(async () => undefined),
      ),
    ).resolves.toMatchObject({ status: 'success', value: false })
    await expect(
      fileAccess.detectSlidesReadOnly(
        path,
        vi.fn(async () => Promise.reject(Object.assign(new Error(code), { code }))),
      ),
    ).resolves.toMatchObject({ status: 'success', value: true })
  })

  it('returns a structured diagnostic for an inconclusive write probe', async () => {
    const { detectSlidesReadOnly } = await import('../src/main/slides-readonly')
    const result = await detectSlidesReadOnly(
      '/Users/me/decks/report.pptx',
      vi.fn(async () =>
        Promise.reject(Object.assign(new Error('I/O probe failed'), { code: 'EIO' })),
      ),
    )

    expect(result).toMatchObject({
      status: 'failed',
      error: {
        code: 'INTERNAL_ERROR',
        module: 'slides',
        operation: 'open',
        stage: 'read',
        context: { osCode: 'EIO' },
      },
    })
  })

  it('accepts only primitive state fields and rejects document payloads', () => {
    const parse = (sharedIpc as unknown as { parseSlidesSessionState?: SessionStateParser })
      .parseSlidesSessionState
    expect(typeof parse).toBe('function')
    if (!parse) return

    expect(parse({ dirty: true, readOnly: false, filePath: '/decks/report.pptx' })).toEqual({
      dirty: true,
      readOnly: false,
      filePath: '/decks/report.pptx',
    })
    expect(() =>
      parse({
        dirty: true,
        readOnly: false,
        filePath: '/decks/report.pptx',
        slides: [{ text: 'must not cross session-state IPC' }],
      }),
    ).toThrow('Invalid Slides session state')
    expect(() => parse({ dirty: 1, readOnly: false })).toThrow('Invalid Slides session state')
    expect(() => parse({ dirty: false, readOnly: 'yes' })).toThrow('Invalid Slides session state')
    expect(() => parse({ dirty: false, readOnly: false, filePath: null })).toThrow(
      'Invalid Slides session state',
    )
  })

  it('contextBridge structured cloning rejects Proxies before preload invocation', () => {
    const report = slidesApi.reportSessionState
    expect(typeof report).toBe('function')
    if (typeof report !== 'function') return

    const valid = { dirty: true, readOnly: false, filePath: '/decks/report.pptx' }
    const transparent = new Proxy(valid, {})
    const trap = vi.fn(() => {
      throw new Error('Proxy trap must not run')
    })
    const masquerading = new Proxy(valid, {
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
      get: trap,
    })

    const invokeAcrossContextBridge = (value: unknown) => report(structuredClone(value))

    expect(() => invokeAcrossContextBridge(transparent)).toThrow(/could not be cloned/i)
    expect(() => invokeAcrossContextBridge(masquerading)).toThrow(/could not be cloned/i)

    expect(electron.send).not.toHaveBeenCalled()
    expect(trap).not.toHaveBeenCalled()
  })

  it('main validates state and ignores destroyed or replaced renderer ids', async () => {
    const mainState = await import('../src/main/slides-session-state-ipc').catch(() => null)
    expect(mainState).not.toBeNull()
    if (!mainState) return

    let listener: ((event: unknown, state: unknown) => void) | undefined
    const onSessionState = vi.fn()
    const currentIds = new Set([41])
    mainState.registerSlidesSessionStateIpc(
      {
        on: vi.fn((_channel: string, next: typeof listener) => {
          listener = next
        }),
      } as never,
      {
        isCurrentWebContents: (id: number) => currentIds.has(id),
        onSessionState,
      },
    )
    expect(listener).toBeDefined()

    listener?.(
      { sender: { id: 41, isDestroyed: () => false } },
      { dirty: true, readOnly: true, filePath: '/decks/readonly.pptx' },
    )
    expect(onSessionState).toHaveBeenLastCalledWith(41, {
      dirty: true,
      readOnly: true,
      filePath: '/decks/readonly.pptx',
    })

    onSessionState.mockClear()
    listener?.(
      { sender: { id: 41, isDestroyed: () => false } },
      {
        dirty: false,
        readOnly: false,
        slides: [{ elements: [{ text: 'must stay in renderer' }] }],
      },
    )
    expect(onSessionState).not.toHaveBeenCalled()

    const valid = { dirty: true, readOnly: false, filePath: '/decks/report.pptx' }
    const transparent = new Proxy(valid, {})
    const trap = vi.fn(() => {
      throw new Error('Proxy trap must not run')
    })
    const masquerading = new Proxy(valid, {
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
      get: trap,
    })
    listener?.({ sender: { id: 41, isDestroyed: () => false } }, transparent)
    listener?.({ sender: { id: 41, isDestroyed: () => false } }, masquerading)
    expect(onSessionState).not.toHaveBeenCalled()
    expect(trap).not.toHaveBeenCalled()

    currentIds.delete(41)
    currentIds.add(42)
    listener?.(
      { sender: { id: 41, isDestroyed: () => false } },
      { dirty: false, readOnly: false, filePath: '/decks/readonly.pptx' },
    )
    listener?.(
      { sender: { id: 42, isDestroyed: () => true } },
      { dirty: false, readOnly: false, filePath: '/decks/readonly.pptx' },
    )
    expect(onSessionState).not.toHaveBeenCalled()
  })

  it('preload sends only validated primitive session state', () => {
    const report = slidesApi.reportSessionState
    expect(typeof report).toBe('function')
    if (typeof report !== 'function') return

    report({ dirty: true, readOnly: true, filePath: '/decks/readonly.pptx' })
    expect(electron.send).toHaveBeenCalledWith('slides:session-state', {
      dirty: true,
      readOnly: true,
      filePath: '/decks/readonly.pptx',
    })

    electron.send.mockClear()
    report({
      dirty: true,
      readOnly: false,
      slides: [{ elements: [{ text: 'private deck content' }] }],
    })
    expect(electron.send).not.toHaveBeenCalled()
  })

  it('reports dirty/read-only/path transitions from primitive dependencies only', async () => {
    const hookModule = await import('../src/renderer/session-state-report').catch(() => null)
    expect(hookModule).not.toBeNull()
    if (!hookModule) return

    const report = vi.fn()
    Object.defineProperty(window, 'slidesApi', {
      configurable: true,
      value: { reportSessionState: report },
    })
    const host = document.createElement('div')
    const root = createRoot(host)
    const Harness = (props: {
      dirty: boolean
      readOnly: boolean
      filePath?: string
      rendererPayloadVersion: number
    }) => {
      hookModule.useReportSlidesSessionState(props.dirty, props.readOnly, props.filePath)
      return null
    }

    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: false,
          readOnly: false,
          rendererPayloadVersion: 1,
        }),
      )
    })
    expect(report).toHaveBeenLastCalledWith({ dirty: false, readOnly: false })

    report.mockClear()
    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: true,
          readOnly: false,
          filePath: '/decks/report.pptx',
          rendererPayloadVersion: 2,
        }),
      )
    })
    expect(report).toHaveBeenCalledOnce()
    expect(report).toHaveBeenLastCalledWith({
      dirty: true,
      readOnly: false,
      filePath: '/decks/report.pptx',
    })

    report.mockClear()
    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: true,
          readOnly: false,
          filePath: '/decks/report.pptx',
          rendererPayloadVersion: 3,
        }),
      )
    })
    expect(report).not.toHaveBeenCalled()

    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: false,
          readOnly: false,
          filePath: '/decks/report.pptx',
          rendererPayloadVersion: 4,
        }),
      )
    })
    expect(report).toHaveBeenLastCalledWith({
      dirty: false,
      readOnly: false,
      filePath: '/decks/report.pptx',
    })

    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: false,
          readOnly: true,
          filePath: '/decks/readonly.pptx',
          rendererPayloadVersion: 5,
        }),
      )
    })
    expect(report).toHaveBeenLastCalledWith({
      dirty: false,
      readOnly: true,
      filePath: '/decks/readonly.pptx',
    })

    await act(async () => {
      root.render(
        createElement(Harness, {
          dirty: true,
          readOnly: false,
          filePath: '',
          rendererPayloadVersion: 6,
        }),
      )
    })
    expect(report).toHaveBeenLastCalledWith({
      dirty: true,
      readOnly: false,
      filePath: '',
    })

    await act(async () => root.unmount())
  })

  it('rebinds exactly one crashed session and its recovery identity to the replacement renderer', async () => {
    const restartModule = await import('../src/main/slides-restart').catch(() => null)
    expect(restartModule).not.toBeNull()
    if (!restartModule) return

    const crashedSession = { path: '/decks/report.pptx', edited: true, readOnly: true }
    const unrelatedSession = { path: '/decks/other.pptx', edited: false, readOnly: false }
    const sessions = new Map([
      [71, crashedSession],
      [90, unrelatedSession],
    ])
    const untitledRecovery = new Map<number, string>()
    const store = new restartModule.SlidesRestartStore(
      sessions,
      untitledRecovery,
      (filePath: string) => `/recovery/${filePath.split('/').pop()}`,
    )

    store.retain(71, true)
    expect(store.shouldRetainOnDestroy(71)).toBe(true)
    expect(store.isCurrentWebContents(71)).toBe(false)

    const binding = store.rebind(71, 72)

    expect(binding).toMatchObject({
      oldWebContentsId: 71,
      newWebContentsId: 72,
      filePath: '/decks/report.pptx',
      recoveryPath: '/recovery/report.pptx',
      session: crashedSession,
    })
    expect(sessions.has(71)).toBe(false)
    expect(sessions.get(72)).toBe(crashedSession)
    expect(sessions.get(72)?.readOnly).toBe(true)
    expect(sessions.get(90)).toBe(unrelatedSession)
    expect(store.isCurrentWebContents(71)).toBe(false)
    expect(store.isCurrentWebContents(72)).toBe(false)
    store.finishRestore(72)
    expect(store.isCurrentWebContents(72)).toBe(true)
  })

  it('rebinds an untitled recovery draft and compares recovery freshness strictly', async () => {
    const restartModule = await import('../src/main/slides-restart').catch(() => null)
    expect(restartModule).not.toBeNull()
    if (!restartModule) return

    const session = { path: '', edited: true }
    const sessions = new Map([[81, session]])
    const untitledRecovery = new Map([[81, '/drafts/untitled-recovery.pptx']])
    const store = new restartModule.SlidesRestartStore(
      sessions,
      untitledRecovery,
      (filePath: string) => `/recovery/${filePath}`,
    )
    store.retain(81, true)

    expect(store.rebind(81, 82)).toMatchObject({
      filePath: '',
      untitledRecoveryPath: '/drafts/untitled-recovery.pptx',
    })
    expect(untitledRecovery.has(81)).toBe(false)
    expect(untitledRecovery.get(82)).toBe('/drafts/untitled-recovery.pptx')
    expect(restartModule.recoveryIsNewer(200, 100)).toBe(true)
    expect(restartModule.recoveryIsNewer(100, 100)).toBe(false)
    expect(restartModule.recoveryIsNewer(99, 100)).toBe(false)
  })

  it('keeps the same renderer gated after crash reload until hydration finishes', async () => {
    const restartModule = await import('../src/main/slides-restart')
    const sessions = new Map([[91, { path: '/decks/report.pptx' }]])
    const store = new restartModule.SlidesRestartStore(
      sessions,
      new Map<number, string>(),
      (path: string) => `/recovery/${path}`,
    )
    store.retain(91, true)
    expect(store.isCurrentWebContents(91)).toBe(false)

    store.revive(91)

    expect(store.isCurrentWebContents(91)).toBe(false)
    store.finishRestore(91)
    expect(store.isCurrentWebContents(91)).toBe(true)
  })

  it('rejects initial and late state after same-id reload until hydrated dirty state', async () => {
    const { SlidesRestartStore } = await import('../src/main/slides-restart')
    const { registerSlidesSessionStateIpc } = await import('../src/main/slides-session-state-ipc')
    const sessions = new Map([[93, { path: '/decks/report.pptx' }]])
    const store = new SlidesRestartStore(
      sessions,
      new Map<number, string>(),
      (path: string) => `/recovery/${path}`,
    )
    let listener: ((event: unknown, state: unknown) => void) | undefined
    const onSessionState = vi.fn()
    registerSlidesSessionStateIpc(
      {
        on: vi.fn((_channel: string, next: typeof listener) => {
          listener = next
        }),
      } as never,
      {
        isCurrentWebContents: (id) => store.isCurrentWebContents(id),
        onSessionState,
      },
    )

    store.retain(93, true)
    store.revive(93)
    listener?.(
      { sender: { id: 93, isDestroyed: () => false } },
      { dirty: false, readOnly: false, filePath: '/decks/report.pptx' },
    )
    listener?.(
      { sender: { id: 93, isDestroyed: () => false } },
      { dirty: true, readOnly: true, filePath: '/decks/report.pptx' },
    )
    expect(onSessionState).not.toHaveBeenCalled()

    store.finishRestore(93)
    listener?.(
      { sender: { id: 93, isDestroyed: () => false } },
      { dirty: true, readOnly: true, filePath: '/decks/report.pptx' },
    )
    expect(onSessionState).toHaveBeenCalledOnce()
    expect(onSessionState).toHaveBeenCalledWith(93, {
      dirty: true,
      readOnly: true,
      filePath: '/decks/report.pptx',
    })
  })

  it('releases a responsive renderer candidate without entering hydration gating', async () => {
    const { SlidesRestartStore } = await import('../src/main/slides-restart')
    const sessions = new Map([[92, { path: '/decks/report.pptx' }]])
    const store = new SlidesRestartStore(
      sessions,
      new Map<number, string>(),
      (path: string) => `/recovery/${path}`,
    )

    store.retain(92, false)
    expect(store.isCurrentWebContents(92)).toBe(true)
    store.releaseResponsive(92)

    expect(store.isCurrentWebContents(92)).toBe(true)
    expect(store.shouldRetainOnDestroy(92)).toBe(false)
  })

  it('does not retain tombstones across normal destroy churn or completed restore', async () => {
    const { SlidesRestartStore } = await import('../src/main/slides-restart')
    const sessions = new Map<number, { path: string }>()
    const store = new SlidesRestartStore(
      sessions,
      new Map<number, string>(),
      (path: string) => `/recovery/${path}`,
    )

    for (let id = 100; id < 200; id += 1) {
      expect(store.shouldRetainOnDestroy(id)).toBe(false)
    }
    for (let id = 100; id < 200; id += 1) {
      sessions.set(id, { path: `/decks/${id}.pptx` })
      expect(store.isCurrentWebContents(id)).toBe(true)
    }

    sessions.set(201, { path: '/decks/crashed.pptx' })
    store.retain(201, true)
    store.rebind(201, 202)
    store.finishRestore(202)
    sessions.set(201, { path: '/decks/reused-id.pptx' })

    expect(store.isCurrentWebContents(201)).toBe(true)
    expect(store.isCurrentWebContents(202)).toBe(true)
  })
})
