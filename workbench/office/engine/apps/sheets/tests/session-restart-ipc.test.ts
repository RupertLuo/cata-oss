import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import {
  parseSessionRestartedPayload,
  subscribeSessionRestarted,
} from '../src/preload/session-restart-ipc'

describe('strict session restart IPC', () => {
  it('keeps the sandboxed preload free of unsupported runtime imports', () => {
    const sheetsRoot = fileURLToPath(new URL('../', import.meta.url))
    const preloadSource = readFileSync(join(sheetsRoot, 'src/preload/index.ts'), 'utf8')
    const restartSource = readFileSync(
      join(sheetsRoot, 'src/preload/session-restart-ipc.ts'),
      'utf8',
    )
    const packageJson = JSON.parse(readFileSync(join(sheetsRoot, 'package.json'), 'utf8')) as {
      scripts?: { build?: string }
    }
    const nodeImports = [
      ...`${preloadSource}\n${restartSource}`.matchAll(/from ['"](node:[^'"]+)['"]/g),
    ].map(([, specifier]) => specifier)

    expect(nodeImports).toEqual([])
    expect(packageJson.scripts?.build).toContain('check-sandbox-preload-bundle.cjs')
  })

  it('accepts an exact plain payload and unsubscribe removes the exact wrapped listener', () => {
    const ipc = fakeIpc()
    const callback = vi.fn()
    const unsubscribe = subscribeSessionRestarted(ipc, callback)
    const wrapped = ipc.on.mock.calls[0]![1]
    const payload = restartPayload()

    wrapped({}, payload)
    unsubscribe()

    expect(callback).toHaveBeenCalledWith(payload)
    expect(ipc.removeListener).toHaveBeenCalledWith('sheets:session-restarted', wrapped)
  })

  it.each([
    ['unknown field', () => ({ ...restartPayload(), extra: true })],
    ['class instance', () => Object.assign(new (class Payload {})(), restartPayload())],
    ['Date', () => ({ ...restartPayload(), file: new Date() })],
    [
      'non-enumerable',
      () => Object.defineProperty(restartPayload(), 'hidden', { value: true, enumerable: false }),
    ],
    ['symbol field', () => Object.assign(restartPayload(), { [Symbol('hidden')]: true })],
  ])('rejects %s payloads', (_name, makePayload) => {
    expect(() => parseSessionRestartedPayload(makePayload())).toThrow('Invalid session restart')
  })

  it('rejects accessors and proxies without invoking attacker code', () => {
    let getterCalls = 0
    let trapCalls = 0
    const accessor = restartPayload() as Record<string, unknown>
    Object.defineProperty(accessor, 'previousSessionId', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return '11111111-1111-4111-8111-111111111111'
      },
    })
    const proxy = new Proxy(restartPayload(), {
      get: (target, property, receiver) => {
        trapCalls += 1
        return Reflect.get(target, property, receiver)
      },
      ownKeys: (target) => {
        trapCalls += 1
        return Reflect.ownKeys(target)
      },
    })

    expect(() => parseSessionRestartedPayload(accessor)).toThrow()
    // Electron uses structured clone before invoking a main-to-renderer IPC
    // listener, so a Proxy is rejected before this parser can observe it.
    expect(() => structuredClone(proxy)).toThrow()
    expect(getterCalls).toBe(0)
    expect(trapCalls).toBe(0)
  })
})

function fakeIpc() {
  return { on: vi.fn(), removeListener: vi.fn() }
}

function restartPayload() {
  return {
    previousSessionId: '11111111-1111-4111-8111-111111111111',
    file: {
      sessionId: '22222222-2222-4222-8222-222222222222',
      name: 'report.xlsx',
      path: 'C:\\workbooks\\report.xlsx',
      sha256: 'a'.repeat(64),
      entryCount: 1,
      sheets: [
        {
          id: 'sheet-1',
          name: 'Sheet1',
          rowCount: 10,
          columnCount: 10,
          columnWidths: [],
          defaultRowHeight: null,
          defaultColumnWidth: null,
          freeze: null,
          hidden: false,
          tabColor: null,
          showGridLines: true,
          tables: [],
          comments: [],
          pivotRanges: [],
          pivotTables: [],
          sparklines: [],
        },
      ],
      styles: [],
      dxfStyles: [],
      visuals: [],
      definedNames: [],
      readOnly: false,
    },
  }
}
