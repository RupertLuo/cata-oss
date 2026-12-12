import { validateDocxForOpen } from './docx-package-validation'

export interface RecoverySelectionInput {
  original: Buffer
  recovery: Buffer
  originalMtimeMs: number
  recoveryMtimeMs: number
  choose(): Promise<'restore' | 'discard'>
}

export interface RecoverySelection {
  bytes: Buffer
  recovered: boolean
  deleteRecovery: boolean
}

export async function selectRecoveryBytes(
  input: RecoverySelectionInput,
): Promise<RecoverySelection> {
  const [originalValidation, recoveryValidation] = await Promise.all([
    validateDocxForOpen(input.original),
    validateDocxForOpen(input.recovery),
  ])
  const originalValid = originalValidation.status === 'success'
  const recoveryValid = recoveryValidation.status === 'success'

  if (!originalValid) {
    return recoveryValid
      ? { bytes: input.recovery, recovered: true, deleteRecovery: false }
      : { bytes: input.original, recovered: false, deleteRecovery: false }
  }
  if (!recoveryValid) {
    return { bytes: input.original, recovered: false, deleteRecovery: true }
  }
  if (input.recoveryMtimeMs <= input.originalMtimeMs) {
    return { bytes: input.original, recovered: false, deleteRecovery: true }
  }

  return (await input.choose()) === 'restore'
    ? { bytes: input.recovery, recovered: true, deleteRecovery: false }
    : { bytes: input.original, recovered: false, deleteRecovery: true }
}
