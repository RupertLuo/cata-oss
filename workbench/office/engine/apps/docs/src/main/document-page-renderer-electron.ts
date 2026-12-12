import { app } from 'electron'
import { captureDocumentPages } from './document-page-capture'
import type { DocumentPageCompositor, RenderedDocumentPage } from './document-page-renderer'
import { createDocsRenderWindow } from './docs-main'

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('document rendering was aborted')
}

export function createElectronDocumentPageCompositor(): DocumentPageCompositor {
  return {
    async render(filePath: string, signal: AbortSignal): Promise<RenderedDocumentPage[]> {
      await app.whenReady()
      if (signal.aborted) throw abortReason(signal)
      const renderWindow = createDocsRenderWindow(filePath)
      const window = renderWindow.window

      let loadedResolve!: () => void
      let loadedReject!: (error: Error) => void
      const loaded = new Promise<void>((resolve, reject) => {
        loadedResolve = resolve
        loadedReject = reject
      })
      let terminalReject!: (error: Error) => void
      const terminal = new Promise<never>((_resolve, reject) => {
        terminalReject = reject
      })

      const onLoaded = () => loadedResolve()
      const onLoadFailed = (_event: unknown, code: unknown, description: unknown) =>
        loadedReject(
          new Error(
            `hidden Docs renderer failed to load (${String(code)}): ${String(description)}`,
          ),
        )
      const onRendererGone = (_event: unknown, details: unknown) =>
        terminalReject(new Error(`hidden Docs renderer process exited: ${JSON.stringify(details)}`))
      const onWindowClosed = () => terminalReject(new Error('hidden Docs renderer window closed'))
      const onAbort = () => terminalReject(abortReason(signal))

      window.webContents.once('did-finish-load', onLoaded)
      window.webContents.once('did-fail-load', onLoadFailed)
      window.webContents.once('render-process-gone', onRendererGone)
      window.once('closed', onWindowClosed)
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        const navigation = renderWindow.load()
        await Promise.race([navigation, loaded, terminal])
        return await Promise.race([captureDocumentPages(window, signal), terminal])
      } finally {
        signal.removeEventListener('abort', onAbort)
        window.webContents.removeListener('did-finish-load', onLoaded)
        window.webContents.removeListener('did-fail-load', onLoadFailed)
        window.webContents.removeListener('render-process-gone', onRendererGone)
        window.removeListener('closed', onWindowClosed)
        if (!window.isDestroyed()) window.destroy()
      }
    },
  }
}
