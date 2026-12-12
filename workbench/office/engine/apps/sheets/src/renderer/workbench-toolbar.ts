/**
 * Workbench owns the outer window chrome and can dock a workbook into a
 * narrow preview pane.  Keep this decision separate from the renderer query
 * string so standalone Sheets retains its full desktop ribbon.
 */
export type SheetsToolbarHostMode = 'resolving' | 'standalone' | 'workbench' | 'failed'

export function shouldUseWorkbenchCompactToolbar(hostMode: SheetsToolbarHostMode): boolean {
  return hostMode === 'workbench'
}
