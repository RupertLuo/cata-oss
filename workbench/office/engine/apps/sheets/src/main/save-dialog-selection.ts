import type { OfficeDiagnostic } from '@genoffice/office-runtime'
import { sheetsDiagnostic } from './sheets-diagnostics'

export type SaveDialogOutcome =
  | { readonly status: 'canceled' }
  | { readonly status: 'failed'; readonly error: OfficeDiagnostic }
  | { readonly status: 'selected'; readonly filePath: string }

export function resolveSaveDialogSelection(selection: {
  readonly canceled: boolean
  readonly filePath?: string | undefined
}): SaveDialogOutcome {
  if (selection.canceled) return { status: 'canceled' }
  if (!selection.filePath) {
    return {
      status: 'failed',
      error: sheetsDiagnostic(new Error('Save dialog returned no file path.'), 'save', 'route', {}),
    }
  }
  return { status: 'selected', filePath: selection.filePath }
}
