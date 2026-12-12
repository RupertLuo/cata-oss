import { describe, expect, it, vi } from 'vitest'
import {
  decodeDocsSaveRequest,
  decodeDocsSessionState,
  decodeNamedSaveRequest,
  decodeRecoveryWriteRequest,
} from '../src/main/strict-ipc'

const bytes = new Uint8Array([1, 2, 3]).buffer

function expectIpcFailure(result: ReturnType<typeof decodeDocsSaveRequest>, secret?: string): void {
  expect(result.status).toBe('failed')
  if (result.status === 'failed') {
    expect(result.error).toMatchObject({
      code: 'IPC_VALIDATION_FAILED',
      stage: 'route',
      context: {},
    })
    expect(result.error.technicalDetail).toBeUndefined()
  }
  if (secret) expect(JSON.stringify(result)).not.toContain(secret)
}

describe('strict Docs IPC decoding', () => {
  it('accepts only the documented save fields on plain or null-prototype records', () => {
    expect(
      decodeDocsSaveRequest({
        path: 'C:\\documents\\report.docx',
        data: bytes,
        auto: true,
        overwriteExternal: false,
      }),
    ).toMatchObject({
      status: 'success',
      value: {
        path: 'C:\\documents\\report.docx',
        data: bytes,
        auto: true,
        overwriteExternal: false,
      },
    })

    const nullPrototype = Object.assign(Object.create(null) as object, {
      defaultName: 'report.docx',
      data: bytes,
      previousPath: 'old-report.docx',
    })
    expect(decodeNamedSaveRequest(nullPrototype, 'save-as')).toMatchObject({
      status: 'success',
      value: { defaultName: 'report.docx', data: bytes, previousPath: 'old-report.docx' },
    })
  })

  it('rejects inherited, accessor, non-enumerable, symbol, class, Date, and unknown fields', () => {
    const inherited = Object.create({ auto: true }) as Record<string, unknown>
    Object.assign(inherited, { path: 'report.docx', data: bytes })

    let getterCalls = 0
    const accessor = { path: 'report.docx', data: bytes }
    Object.defineProperty(accessor, 'auto', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return true
      },
    })

    const nonEnumerable = { path: 'report.docx', data: bytes }
    Object.defineProperty(nonEnumerable, 'auto', { enumerable: false, value: true })

    const symbol = { path: 'report.docx', data: bytes, [Symbol('secret')]: true }
    class SaveRequest {
      path = 'report.docx'
      data = bytes
    }

    const secret = 'SECRET_DOCUMENT_TEXT'
    for (const value of [
      inherited,
      accessor,
      nonEnumerable,
      symbol,
      new SaveRequest(),
      new Date(),
      { path: 'report.docx', data: bytes, text: secret },
    ]) {
      expectIpcFailure(decodeDocsSaveRequest(value), secret)
    }
    expect(getterCalls).toBe(0)
  })

  it('rejects a Proxy without invoking any attacker-controlled trap', () => {
    const trap = vi.fn(() => {
      throw new Error('trap must not run')
    })
    const proxy = new Proxy(
      { path: 'report.docx', data: bytes },
      {
        get: trap,
        getPrototypeOf: trap,
        ownKeys: trap,
        getOwnPropertyDescriptor: trap,
      },
    )

    expectIpcFailure(decodeDocsSaveRequest(proxy))
    expect(trap).not.toHaveBeenCalled()
  })

  it('rejects an autosave request that also asks to overwrite an external change', () => {
    expectIpcFailure(
      decodeDocsSaveRequest({
        path: 'report.docx',
        data: bytes,
        auto: true,
        overwriteExternal: true,
      }),
    )
  })

  it('requires a non-empty opaque generation token on recovery writes', () => {
    expect(
      decodeRecoveryWriteRequest({ path: 'report.docx', data: bytes, token: 'generation-token' }),
    ).toMatchObject({
      status: 'success',
      value: { path: 'report.docx', data: bytes, token: 'generation-token' },
    })
    for (const value of [
      { path: 'report.docx', data: bytes },
      { path: 'report.docx', data: bytes, token: '' },
      { path: 'report.docx', data: bytes, token: 1 },
    ]) {
      expect(decodeRecoveryWriteRequest(value).status).toBe('failed')
    }
  })

  it.each([
    'C:\\outside.docx',
    'C:outside.docx',
    '/tmp/outside.docx',
    '.',
    '..',
    '../outside.docx',
    '..\\outside.docx',
    'folder/report.docx',
    'folder\\report.docx',
  ])('rejects non-basename defaultName %s', (defaultName) => {
    expect(decodeNamedSaveRequest({ defaultName, data: bytes }, 'save-as').status).toBe('failed')
  })

  it('strictly decodes primitive session state without text or nullable paths', () => {
    expect(
      decodeDocsSessionState({ dirty: true, readOnly: false, filePath: 'report.docx' }),
    ).toMatchObject({
      status: 'success',
      value: { dirty: true, readOnly: false, filePath: 'report.docx' },
    })
    expect(decodeDocsSessionState({ dirty: false, readOnly: true })).toMatchObject({
      status: 'success',
      value: { dirty: false, readOnly: true },
    })
    for (const value of [
      { dirty: 1, readOnly: false },
      { dirty: false, readOnly: false, filePath: null },
      { dirty: false, readOnly: false, text: 'SECRET_DOCUMENT_TEXT' },
    ]) {
      const result = decodeDocsSessionState(value)
      expect(result.status).toBe('failed')
      expect(JSON.stringify(result)).not.toContain('SECRET_DOCUMENT_TEXT')
    }
  })
})
