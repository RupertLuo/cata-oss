import { loadFile, type FileActionContext } from './file-actions'

/** Install the bound package directly, including when no document exists yet. */
export async function installDocsWorkspacePackage(
  ctx: FileActionContext,
  bytes: Uint8Array,
  sessionId: string,
  displayName: string,
): Promise<void> {
  const current = ctx.doc
  const data = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  ctx.contentRevisionRef.suspended = true
  try {
    const loaded = await loadFile(
      ctx,
      {
        status: 'success',
        warnings: [],
        value: {
          // Main owns the real path; the renderer only receives this opaque identity.
          path: `cata-office:${sessionId}`,
          name: displayName,
          data,
          hash: current?.hash ?? '',
          recovered: false,
        },
      },
      { documentSwap: current === null, updateRecent: false },
    )
    if (!loaded) throw new Error('document workspace package could not be installed')
    ctx.dirtyRef.current = false
  } finally {
    ctx.contentRevisionRef.suspended = false
  }
}
