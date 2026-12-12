import type { IpcMain } from 'electron'
import { types as nodeTypes } from 'node:util'
import type { OfficeHostCallbacks } from '@genoffice/office-runtime'

import { parseSlidesSessionState } from '../shared/ipc'

export interface SlidesSessionStateIpcDependencies {
  isCurrentWebContents(webContentsId: number): boolean
  onSessionState: OfficeHostCallbacks['onSessionState']
}

export function registerSlidesSessionStateIpc(
  ipc: Pick<IpcMain, 'on'>,
  dependencies: SlidesSessionStateIpcDependencies,
): void {
  ipc.on('slides:session-state', (event, input: unknown) => {
    if (event.sender.isDestroyed() || !dependencies.isCurrentWebContents(event.sender.id)) return
    if (nodeTypes.isProxy(input)) return
    try {
      dependencies.onSessionState(event.sender.id, parseSlidesSessionState(input))
    } catch {
      // Invalid renderer state is ignored at the trusted main-process boundary.
    }
  })
}
