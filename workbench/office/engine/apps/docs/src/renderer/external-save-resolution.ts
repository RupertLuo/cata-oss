import { canceled, type OfficeResult, type OfficeSaveOutcome } from '@genoffice/office-runtime'

export type ExternalSaveChoice = 'reload' | 'save-as' | 'overwrite' | 'cancel'

export interface ExternalSaveResolutionDeps {
  chooseAction(): Promise<ExternalSaveChoice>
  reload(): Promise<void>
  saveAs(): Promise<OfficeResult<OfficeSaveOutcome>>
  overwrite(): Promise<OfficeResult<OfficeSaveOutcome>>
}

export type ExternalSaveResolution =
  { kind: 'result'; result: OfficeResult<OfficeSaveOutcome> } | { kind: 'reloaded' }

export async function resolveExistingSaveResult(
  initial: OfficeResult<OfficeSaveOutcome>,
  auto: boolean,
  deps: ExternalSaveResolutionDeps,
): Promise<ExternalSaveResolution> {
  if (auto || initial.status !== 'failed' || initial.error.code !== 'SAVE_EXTERNAL_MODIFIED') {
    return { kind: 'result', result: initial }
  }

  const action = await deps.chooseAction()
  if (action === 'reload') {
    await deps.reload()
    return { kind: 'reloaded' }
  }
  if (action === 'save-as') return { kind: 'result', result: await deps.saveAs() }
  if (action === 'overwrite') return { kind: 'result', result: await deps.overwrite() }
  return { kind: 'result', result: canceled() }
}
