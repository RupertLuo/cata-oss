import { describe, expect, it, vi } from 'vitest'

import { runDocumentPageRendererCli } from '../src/main/document-page-renderer-cli'

describe('document page renderer CLI', () => {
  it('reads one JSON request and writes exactly one JSON response with diagnostics off stdout', async () => {
    const stdout = vi.fn()
    const stderr = vi.fn()
    const execute = vi.fn(async () => ({
      protocol_version: 1 as const,
      images: ['C:\\pages\\page-1.png'],
      count: 1,
    }))

    const code = await runDocumentPageRendererCli(
      {
        readStdin: async () => '{"protocol_version":1,"file_path":"C:\\\\input.docx"}\n',
        writeStdout: stdout,
        writeStderr: stderr,
      },
      execute,
    )

    expect(code).toBe(0)
    expect(execute).toHaveBeenCalledWith({
      protocol_version: 1,
      file_path: 'C:\\input.docx',
    })
    expect(stdout).toHaveBeenCalledTimes(1)
    expect(JSON.parse(stdout.mock.calls[0][0])).toEqual({
      protocol_version: 1,
      images: ['C:\\pages\\page-1.png'],
      count: 1,
    })
    expect(stderr).not.toHaveBeenCalled()
  })

  it('returns one invalid-arguments envelope for malformed or noisy stdin', async () => {
    for (const input of ['not json', '{}\n{}', '{"protocol_version":1}\nnoise']) {
      const writes: string[] = []
      const code = await runDocumentPageRendererCli(
        {
          readStdin: async () => input,
          writeStdout: (value) => writes.push(value),
          writeStderr: () => {},
        },
        vi.fn(),
      )
      expect(code).toBe(2)
      expect(writes).toHaveLength(1)
      expect(JSON.parse(writes[0])).toEqual({
        protocol_version: 1,
        error: { code: 'invalid_arguments', message: expect.any(String) },
      })
    }
  })

  it('maps an unexpected execution rejection to renderer_crash rather than invalid arguments', async () => {
    const writes: string[] = []
    const code = await runDocumentPageRendererCli(
      {
        readStdin: async () => '{"protocol_version":1,"file_path":"C:\\\\input.docx"}',
        writeStdout: (value) => writes.push(value),
        writeStderr: () => {},
      },
      async () => Promise.reject(new Error('unexpected execution failure')),
    )

    expect(code).toBe(1)
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0])).toEqual({
      protocol_version: 1,
      error: { code: 'renderer_crash', message: expect.any(String) },
    })
  })
})
