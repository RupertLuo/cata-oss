export const IPC_CHANNELS = {
  selectWorkbook: 'workbook:select',
  openWorkspaceWorkbook: 'workbook:open-workspace-source',
  readWorkbookRange: 'workbook:read-range',
  readWorkbookFormulas: 'workbook:read-formulas',
  recalcWorkbook: 'workbook:recalc',
  readWorkbookMedia: 'workbook:read-media',
  readPivotDefinition: 'workbook:read-pivot-definition',
  readLocalImage: 'shell:read-local-image',
  closeWorkbook: 'workbook:close',
  saveWorkbook: 'workbook:save',
  /**
   * Workbench-only: serialize the current in-memory workbook into XLSX bytes.
   * The outer Office editor host owns the canonical workspace file and writes
   * those bytes atomically; the sheets process never receives that file path.
   */
  serializeWorkspaceWorkbook: 'workbook:serialize-workspace',
  /** Crash-recovery copy of a dirty workbook, written under userData */
  writeWorkbookRecovery: 'workbook:write-recovery',
  workbookRenamed: 'workbook:renamed',
  pendingEditsChanged: 'workbook:pending-edits',
  sessionRestarting: 'sheets:session-restarting',
  sessionRestarted: 'sheets:session-restarted',
  sessionRestartFailed: 'sheets:session-restart-failed',
  sessionRestartHydrationFailed: 'sheets:session-restart-hydration-failed',
  retrySessionRestart: 'sheets:session-restart-retry',
  closeSaveRequest: 'workbook:close-save-request',
  closeSaveResult: 'workbook:close-save-result',
  exportPdf: 'workbook:export-pdf',
  openExternal: 'shell:open-external',
  menuAction: 'menu:action',
} as const
