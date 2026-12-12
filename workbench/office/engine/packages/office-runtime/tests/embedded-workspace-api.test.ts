import { describe, expect, it, vi } from 'vitest'

import {
  createEmbeddedWorkspaceApi,
  resolveOfficeWorkspaceMode,
} from '../src/index'

const connection = {
  displayName: 'quarterly-report.docx',
  sessionId: 'editor-session-1',
  kind: 'document' as const,
  revision: 3,
}

describe('embedded editor workspace API', () => {
  it('exposes a local sender-bound session without a path, token, or endpoint', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'cata-office:workspace') return connection
      if (channel === 'cata-office:workspace-load') {
        return { ...connection, bytes: new Uint8Array([0x50, 0x4b, 3, 4]) }
      }
      return { revision: 4, digest: 'sha256:updated' }
    })
    const api = createEmbeddedWorkspaceApi({ invoke })

    await expect(api.connection()).resolves.toEqual(connection)
    await expect(api.load()).resolves.toEqual({
      ...connection,
      bytes: new Uint8Array([0x50, 0x4b, 3, 4]),
    })
    await expect(
      api.save({ expectedRevision: 3, bytes: new Uint8Array([0x50, 0x4b, 3, 4, 5]) }),
    ).resolves.toEqual({ revision: 4, digest: 'sha256:updated' })
    expect(invoke).toHaveBeenNthCalledWith(1, 'cata-office:workspace')
    expect(invoke).toHaveBeenNthCalledWith(2, 'cata-office:workspace-load')
    expect(invoke).toHaveBeenNthCalledWith(3, 'cata-office:workspace-save', {
      expectedRevision: 3,
      bytes: new Uint8Array([0x50, 0x4b, 3, 4, 5]),
    })
  })

  it('fails closed on a mismatched kind or a connection with leaked fields', async () => {
    const api = (value: unknown) =>
      createEmbeddedWorkspaceApi({
        invoke: vi.fn(async () => value),
      })

    await expect(resolveOfficeWorkspaceMode(api(connection), 'document')).resolves.toEqual({
      mode: 'workbench',
      connection,
    })
    await expect(resolveOfficeWorkspaceMode(api({ ...connection, kind: 'presentation' }), 'document'))
      .rejects.toThrow('kind')
    await expect(resolveOfficeWorkspaceMode(api({ ...connection, path: 'C:\\secret.docx' }), 'document'))
      .rejects.toThrow('workspace')
    await expect(resolveOfficeWorkspaceMode(api({ ...connection, displayName: 'C:\\secret.docx' }), 'document'))
      .rejects.toThrow('display name')
  })
})

describe('source preview policy', () => {
  it('preserves the Main read-only restriction and original coordinates through the bridge', async () => {
    const source = { ...connection, readOnly: true, anchor: { sheet: 'Source', row: 10, column: 4 } }
    const api = createEmbeddedWorkspaceApi({ invoke: vi.fn(async (channel: string) => channel === 'cata-office:workspace' ? source : { ...source, bytes: new Uint8Array([1, 2]) }) })
    expect(await api.connection()).toEqual(source)
    expect(await api.load()).toMatchObject(source)
  })
  it('rejects attempts to downgrade a source policy or pass invalid coordinates', async () => {
    for (const invalid of [{ readOnly: false, anchor: null }, { readOnly: true, anchor: { row: -1 } }, { readOnly: true, anchor: { path: '/private/file' } }]) {
      const api = createEmbeddedWorkspaceApi({ invoke: vi.fn(async () => ({ ...connection, ...invalid })) })
      await expect(api.connection()).rejects.toThrow()
    }
  })
})

it('delivers repeated anchor requests and removes the exact event listener on disposal', () => {
  const on = vi.fn(), removeListener = vi.fn(), listener = vi.fn()
  const api = createEmbeddedWorkspaceApi({ invoke: vi.fn(), on, removeListener })
  const dispose = api.onAnchorChanged(listener)
  expect(on.mock.calls[0]![0]).toBe('cata-office:anchor')
  const receive = on.mock.calls[0]![1]
  receive({}, { row: 8 })
  receive({}, { row: 8 })
  receive({}, null)
  expect(listener.mock.calls).toEqual([[{ row: 8 }], [{ row: 8 }], [null]])
  dispose()
  expect(removeListener).toHaveBeenCalledWith('cata-office:anchor', receive)
})

it('preserves bounded source quotes across the sender-bound bridge', async () => {
  const source = { ...connection, readOnly: true, anchor: { page: 2, quote: 'Email SLA 91.7%' } }
  const api = createEmbeddedWorkspaceApi({ invoke: vi.fn(async () => source) })
  expect(await api.connection()).toEqual(source)
  for (const quote of ['', ' ', 'x'.repeat(2001), 123]) {
    const invalid = createEmbeddedWorkspaceApi({ invoke: vi.fn(async () => ({ ...source, anchor: { quote } })) })
    await expect(invalid.connection()).rejects.toThrow('anchor')
  }
})
