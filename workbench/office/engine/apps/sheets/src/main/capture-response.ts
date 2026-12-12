interface CapturedImage {
  toPNG(): Uint8Array
}

interface CaptureSource {
  capturePage(): Promise<CapturedImage>
}

interface CaptureResponse {
  readonly headersSent: boolean
  readonly writableEnded: boolean
  writeHead(statusCode: number, headers?: Record<string, string>): unknown
  end(body?: string | Uint8Array): unknown
}

/** Complete the debug capture request without allowing encoding or response
 * failures to escape as an unhandled promise rejection. */
export async function respondWithCapture(
  webContents: CaptureSource,
  response: CaptureResponse,
): Promise<void> {
  const capture = await Promise.resolve()
    .then(() => webContents.capturePage())
    .then(
      (image) =>
        Promise.resolve()
          .then(() => image.toPNG())
          .then(
            (png) => ({ ok: true as const, png }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
      (error: unknown) => ({ ok: false as const, error }),
    )
  const completion = await Promise.resolve()
    .then(() => {
      if (capture.ok) {
        response.writeHead(200, { 'Content-Type': 'image/png' })
        response.end(capture.png)
        return
      }
      if (!response.headersSent) response.writeHead(500)
      if (!response.writableEnded) response.end(String(capture.error))
    })
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    )
  if (completion.ok) return
  const fallback = await Promise.resolve()
    .then(() => {
      if (!response.headersSent) response.writeHead(500)
      if (!response.writableEnded) response.end(String(completion.error))
    })
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    )
  if (!fallback.ok) console.error('[sheets] capture response failed:', fallback.error)
}
