import type {
  DocumentPageRenderFailure,
  DocumentPageRenderResponse,
} from './document-page-renderer'

interface DocumentPageRendererCliIo {
  readStdin(): Promise<string>
  writeStdout(value: string): void
  writeStderr(value: string): void
}

type ExecuteRender = (request: unknown) => Promise<DocumentPageRenderResponse>

const invalidRequest = (message: string): DocumentPageRenderFailure => ({
  protocol_version: 1,
  error: { code: 'invalid_arguments', message },
})

export async function runDocumentPageRendererCli(
  io: DocumentPageRendererCliIo,
  execute: ExecuteRender,
): Promise<number> {
  let response: DocumentPageRenderResponse
  let request: unknown
  try {
    const input = await io.readStdin()
    request = JSON.parse(input)
  } catch (error: unknown) {
    io.writeStderr(`document page renderer rejected its request: ${String(error)}\n`)
    response = invalidRequest('stdin must contain exactly one valid JSON request')
    io.writeStdout(`${JSON.stringify(response)}\n`)
    return 2
  }
  try {
    response = await execute(request)
  } catch (error: unknown) {
    io.writeStderr(`document page renderer execution failed: ${String(error)}\n`)
    response = {
      protocol_version: 1,
      error: { code: 'renderer_crash', message: 'document renderer execution failed' },
    }
  }
  io.writeStdout(`${JSON.stringify(response)}\n`)
  return 'images' in response ? 0 : response.error.code === 'invalid_arguments' ? 2 : 1
}
