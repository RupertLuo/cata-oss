export type OfficeKind = 'document' | 'spreadsheet' | 'presentation' | 'pdf'

export type CataToolFamily = 'general' | 'document' | 'spreadsheet' | 'presentation'

export type OfficeOperation =
  'create' | 'open' | 'parse' | 'render' | 'save' | 'save-as' | 'recover' | 'close'

export type OfficeErrorStage =
  | 'route'
  | 'read'
  | 'decode'
  | 'parse'
  | 'render'
  | 'serialize'
  | 'verify'
  | 'write-temp'
  | 'external-check'
  | 'replace-target'
  | 'reload'
  | 'sidecar'

export type OfficeRecoveryAction =
  | 'retry'
  | 'save-as'
  | 'reload'
  | 'overwrite'
  | 'open-readonly'
  | 'restart-module'
  | 'copy-diagnostics'

export type OfficeDiagnosticCode =
  | 'INTERNAL_ERROR'
  | 'IPC_VALIDATION_FAILED'
  | 'FILE_UNSUPPORTED'
  | 'FILE_NOT_FOUND'
  | 'FILE_ACCESS_DENIED'
  | 'FILE_LOCKED'
  | 'DISK_FULL'
  | 'PACKAGE_INVALID'
  | 'PACKAGE_PART_MISSING'
  | 'PACKAGE_ENCRYPTED'
  | 'OOXML_PARSE_FAILED'
  | 'OOXML_UNSUPPORTED_FEATURE'
  | 'SAVE_EXTERNAL_MODIFIED'
  | 'SAVE_SERIALIZE_FAILED'
  | 'SAVE_VERIFY_FAILED'
  | 'SAVE_TEMP_WRITE_FAILED'
  | 'SAVE_REPLACE_FAILED'
  | 'SAVE_RELOAD_FAILED'
  | 'RECOVERY_WRITE_FAILED'
  | 'SESSION_STALE'
  | 'RENDERER_CRASHED'
  | 'SIDECAR_NOT_FOUND'
  | 'SIDECAR_SPAWN_FAILED'
  | 'SIDECAR_VERSION_MISMATCH'
  | 'SIDECAR_TIMEOUT'
  | 'SIDECAR_INVALID_RESPONSE'
  | 'SIDECAR_REQUEST_FAILED'
  | 'SIDECAR_EXITED'

export interface OfficeDiagnostic {
  id: string
  code: OfficeDiagnosticCode
  severity: 'warning' | 'error'
  module: 'shell' | 'docs' | 'sheets' | 'slides' | 'pdf'
  operation: OfficeOperation
  stage: OfficeErrorStage
  message: string
  technicalDetail?: string
  recoverable: boolean
  actions: OfficeRecoveryAction[]
  targetChanged?: boolean
  context: {
    sessionId?: string
    fileName?: string
    extension?: string
    packagePart?: string
    causeCode?: OfficeDiagnosticCode
    osCode?: string
    sidecarCode?: string
    sidecarRequestId?: string
    exitCode?: number
    signal?: string
  }
}

export type OfficeResult<T> =
  | { status: 'success'; value: T; warnings: OfficeDiagnostic[] }
  | { status: 'canceled' }
  | { status: 'failed'; error: OfficeDiagnostic }

export interface OfficeSaveOutcome {
  filePath: string
  targetChanged: boolean
}

export interface OfficeSession {
  id: string
  kind: OfficeKind
  filePath?: string
  dirty: boolean
  readOnly: boolean
  save(options?: { overwriteExternal?: boolean }): Promise<OfficeResult<OfficeSaveOutcome>>
  saveAs(path?: string): Promise<OfficeResult<OfficeSaveOutcome>>
  close(options: { discardChanges: boolean }): Promise<OfficeResult<void>>
}

export interface OfficeModule {
  canOpen(filePath: string): boolean
  create(): Promise<OfficeResult<OfficeSession>>
  open(filePath: string): Promise<OfficeResult<OfficeSession>>
}

export interface OfficeSessionState {
  dirty: boolean
  readOnly: boolean
  filePath?: string
}

export interface OfficeHostCallbacks {
  onSessionState(webContentsId: number, state: OfficeSessionState): void
  onDiagnostic(webContentsId: number, diagnostic: OfficeDiagnostic): void
}
