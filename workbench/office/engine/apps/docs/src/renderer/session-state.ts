import type { OfficeSessionState } from '@genoffice/office-runtime'

export function buildRendererSessionState(
  bootReady: boolean,
  hasDocument: boolean,
  dirty: boolean,
  readOnly: boolean,
  filePath: string | undefined,
): OfficeSessionState | undefined {
  if (!bootReady) return undefined
  return {
    dirty: hasDocument && dirty,
    readOnly,
    ...(filePath ? { filePath } : {}),
  }
}
