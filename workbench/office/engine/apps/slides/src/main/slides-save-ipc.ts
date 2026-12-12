import type { IpcMain } from 'electron'

import type { SlidesSaveHandlers } from './slides-save-handlers'

/** Registers the context-isolated save bridge against the production save handlers. */
export function registerSlidesSaveIpc(
  ipc: Pick<IpcMain, 'handle'>,
  handlers: SlidesSaveHandlers,
  assertStandaloneDiskAccess: (senderId: number, operation: string) => void = () => {},
): void {
  ipc.handle('slides:save', async (event, options: unknown) => {
    assertStandaloneDiskAccess(event.sender.id, 'slides:save')
    return handlers.save(event.sender.id, options)
  })

  ipc.handle('slides:save-as', async (event, defaultName: string) => {
    assertStandaloneDiskAccess(event.sender.id, 'slides:save-as')
    return handlers.saveAs(event.sender.id, defaultName)
  })
}
