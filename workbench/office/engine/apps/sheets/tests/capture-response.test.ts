import { describe, expect, it, vi } from 'vitest'

import { respondWithCapture } from '../src/main/capture-response'

describe('capture response', () => {
  it.each([
    [
      'synchronous throw',
      () => {
        throw new Error('sync capture failed')
      },
    ],
    ['asynchronous rejection', async () => Promise.reject(new Error('async capture failed'))],
  ])('returns HTTP 500 for a capturePage %s', async (_label, capturePage) => {
    const response = responseRecorder()

    await expect(respondWithCapture({ capturePage }, response)).resolves.toBeUndefined()

    expect(response.writeHead).toHaveBeenCalledWith(500)
    expect(response.end).toHaveBeenCalledWith(expect.stringContaining('capture failed'))
  })

  it('returns HTTP 500 when PNG encoding fails after capture succeeds', async () => {
    const encodingError = new Error('PNG encoding failed')
    const response = {
      headersSent: false,
      writableEnded: false,
      writeHead: vi.fn((status: number) => {
        response.headersSent = true
        return response
      }),
      end: vi.fn((body?: string | Uint8Array) => {
        response.writableEnded = true
        return response
      }),
    }
    const webContents = {
      capturePage: vi.fn(async () => ({
        toPNG: vi.fn(() => {
          throw encodingError
        }),
      })),
    }

    await expect(respondWithCapture(webContents, response)).resolves.toBeUndefined()

    expect(response.writeHead).toHaveBeenCalledOnce()
    expect(response.writeHead).toHaveBeenCalledWith(500)
    expect(response.end).toHaveBeenCalledWith(String(encodingError))
  })

  it('falls back to HTTP 500 when writing the success response throws', async () => {
    const response = {
      headersSent: false,
      writableEnded: false,
      writeHead: vi.fn((status: number) => {
        if (status === 200) throw new Error('success headers failed')
        response.headersSent = true
        return response
      }),
      end: vi.fn((body?: string | Uint8Array) => {
        response.writableEnded = true
        return response
      }),
    }
    const webContents = {
      capturePage: vi.fn(async () => ({ toPNG: () => new Uint8Array([1, 2, 3]) })),
    }

    await expect(respondWithCapture(webContents, response)).resolves.toBeUndefined()

    expect(response.writeHead).toHaveBeenNthCalledWith(1, 200, {
      'Content-Type': 'image/png',
    })
    expect(response.writeHead).toHaveBeenNthCalledWith(2, 500)
    expect(response.end).toHaveBeenCalledWith('Error: success headers failed')
  })

  it('finishes through the fallback when the first response end throws', async () => {
    const response = responseRecorder()
    response.end
      .mockImplementationOnce(() => {
        throw new Error('success body failed')
      })
      .mockImplementationOnce(() => {
        response.writableEnded = true
        return response
      })
    const webContents = {
      capturePage: vi.fn(async () => ({ toPNG: () => new Uint8Array([1, 2, 3]) })),
    }

    await expect(respondWithCapture(webContents, response)).resolves.toBeUndefined()

    expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'image/png' })
    expect(response.end).toHaveBeenCalledTimes(2)
    expect(response.end).toHaveBeenLastCalledWith('Error: success body failed')
  })
})

function responseRecorder() {
  const response = {
    headersSent: false,
    writableEnded: false,
    writeHead: vi.fn((status: number) => {
      response.headersSent = true
      return response
    }),
    end: vi.fn((body?: string | Uint8Array) => {
      response.writableEnded = true
      return response
    }),
  }
  return response
}
