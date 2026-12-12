import type { OfficeDiagnostic, OfficeResult } from './types'

export const success = <T>(value: T, warnings: OfficeDiagnostic[] = []): OfficeResult<T> => ({
  status: 'success',
  value,
  warnings,
})

export const canceled = (): OfficeResult<never> => ({ status: 'canceled' })

export const failed = <T = never>(error: OfficeDiagnostic): OfficeResult<T> => ({
  status: 'failed',
  error,
})
