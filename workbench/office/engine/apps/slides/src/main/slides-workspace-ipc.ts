import type { IpcMain } from 'electron'

import type { OpenResult } from '../shared/ipc'

const MAX_WORKSPACE_PACKAGE_BYTES = 512 * 1024 * 1024

export interface SlidesWorkspaceIpcHandlers {
  load(webContentsId: number, bytes: Uint8Array): Promise<OpenResult | null>
  serialize(webContentsId: number): Promise<Uint8Array | null>
  confirmSave(webContentsId: number): void | Promise<void>
  assertWorkspaceSender(webContentsId: number): void
}

/**
 * Private package bridge for a Workbench-owned presentation. The outer
 * Workbench host alone owns the real file path and performs the atomic write;
 * Slides only accepts source bytes and returns a save candidate.
 */
export function registerSlidesWorkspaceIpc(
  ipc: Pick<IpcMain, 'handle'>,
  handlers: SlidesWorkspaceIpcHandlers,
): void {
  const sender = (webContentsId: number) => {
    handlers.assertWorkspaceSender(webContentsId)
    return webContentsId
  }

  ipc.handle('slides:workspace-load', async (event, input: unknown) => {
    return handlers.load(sender(event.sender.id), copyWorkspacePackage(input))
  })

  ipc.handle('slides:workspace-serialize', async (event) => {
    return handlers.serialize(sender(event.sender.id))
  })

  ipc.handle('slides:workspace-confirm-save', async (event) => {
    return handlers.confirmSave(sender(event.sender.id))
  })
}

function copyWorkspacePackage(input: unknown): Uint8Array {
  if (
    !(input instanceof Uint8Array) ||
    input.byteLength === 0 ||
    input.byteLength > MAX_WORKSPACE_PACKAGE_BYTES
  ) {
    throw new TypeError('workspace package must be a non-empty Uint8Array within the size limit')
  }
  return new Uint8Array(input)
}
