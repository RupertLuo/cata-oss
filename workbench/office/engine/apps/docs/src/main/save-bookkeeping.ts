export interface ValidatedSaveBookkeepingInput {
  filePath: string
  bytes: Buffer
  previousPath?: string
  grantPath?: boolean
  notify?: boolean
}

export interface ValidatedSaveBookkeepingDeps {
  installBaseline(filePath: string, bytes: Buffer): void
  allowPath(filePath: string): void
  clearRecovery(filePath: string): void
  pushRecent(filePath: string): void
  notifySaved(filePath: string): void
}

export interface ValidatedSaveResultValue {
  filePath: string
  bytes: Buffer
  targetChanged: boolean
}

export function bookkeepValidatedSaveResult(
  result: OfficeResult<ValidatedSaveResultValue>,
  options: Omit<ValidatedSaveBookkeepingInput, 'filePath' | 'bytes'>,
  deps: ValidatedSaveBookkeepingDeps,
): boolean {
  if (result.status !== 'success') return false
  completeValidatedSaveBookkeeping(
    { filePath: result.value.filePath, bytes: result.value.bytes, ...options },
    deps,
  )
  return true
}

export function completeValidatedSaveBookkeeping(
  input: ValidatedSaveBookkeepingInput,
  deps: ValidatedSaveBookkeepingDeps,
): void {
  // The replacement already committed these exact bytes. Install that hash
  // without another filesystem read so the next save has an authoritative base.
  deps.installBaseline(input.filePath, input.bytes)
  if (input.grantPath) deps.allowPath(input.filePath)

  deps.clearRecovery(input.filePath)
  if (input.previousPath && input.previousPath !== input.filePath) {
    deps.clearRecovery(input.previousPath)
  }

  // Recents and shell notification are useful but cannot turn a committed save
  // into a reported failure. Each is isolated so one cannot suppress the other.
  try {
    deps.pushRecent(input.filePath)
  } catch {
    // best effort
  }
  if (input.notify) {
    try {
      deps.notifySaved(input.filePath)
    } catch {
      // best effort
    }
  }
}
import type { OfficeResult } from '@genoffice/office-runtime'
