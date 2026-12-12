interface CloseSaveApi {
  onCloseSaveRequest?(listener: () => void): () => void
  reportCloseSaveResult?(ok: boolean): void
}

/**
 * Workbench saves must not serialize the journal while Univer's cell editor
 * still owns the typed value. The small flow is shared by explicit save and
 * close-save, so their ordering cannot drift apart in App.tsx.
 */
export interface WorkbookSaveAfterActiveCellCommit {
  commitActiveCellEdit: () => Promise<boolean>
  persist: () => Promise<void>
}

export async function saveWorkbookAfterActiveCellCommit(
  flow: WorkbookSaveAfterActiveCellCommit,
): Promise<boolean> {
  if (!(await flow.commitActiveCellEdit())) return false
  await flow.persist()
  return true
}

export interface WorkbookCloseAfterActiveCellCommit
  extends WorkbookSaveAfterActiveCellCommit {
  hasPendingEdits: () => boolean
  reportCloseSaveResult: (ok: boolean) => void
}

/**
 * Close is allowed only after the live editor is committed and any resulting
 * journal entry is durably persisted. A failed commit/save keeps the native
 * editor alive by reporting false to Main.
 */
export async function closeWorkbookAfterActiveCellCommit(
  flow: WorkbookCloseAfterActiveCellCommit,
): Promise<boolean> {
  try {
    if (!(await flow.commitActiveCellEdit())) {
      flow.reportCloseSaveResult(false)
      return false
    }
    if (!flow.hasPendingEdits()) {
      flow.reportCloseSaveResult(true)
      return true
    }
    await flow.persist()
    const saved = !flow.hasPendingEdits()
    flow.reportCloseSaveResult(saved)
    return saved
  } catch {
    flow.reportCloseSaveResult(false)
    return false
  }
}

export function subscribeWorkbookCloseSave(
  api: CloseSaveApi,
  closeSave: () => Promise<void>,
): () => void {
  return (
    api.onCloseSaveRequest?.(() => {
      void closeSave().catch(() => api.reportCloseSaveResult?.(false))
    }) ?? (() => undefined)
  )
}
