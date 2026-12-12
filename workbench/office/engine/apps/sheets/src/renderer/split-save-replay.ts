import type { WorkbookFile, WorkbookPivotAdd, WorkbookTableAdd } from '../shared/desktop-api'
import { createEditJournal, type EditJournal } from './edit-journal'

export interface SplitSaveReplay {
  readonly tableAdditions: readonly WorkbookTableAdd[]
  readonly pivotAdditions: readonly WorkbookPivotAdd[]
  readonly definedNamesState: {
    readonly names: readonly { name: string; formula: string; sheetIndex?: number }[]
    readonly preserveNames: readonly string[]
  } | null
}

export interface InstalledSplitSaveReplay {
  readonly file: WorkbookFile
  readonly editJournal: EditJournal
  readonly uninstalledDefinedNames: Set<string>
}

export function installSplitSaveReplay(
  file: WorkbookFile,
  replay?: SplitSaveReplay,
): InstalledSplitSaveReplay {
  const editJournal = createEditJournal()
  const preservedNames = new Set(replay?.definedNamesState?.preserveNames ?? [])

  if (replay) {
    editJournal.tableAdds.push(...replay.tableAdditions)
    editJournal.pivotAdds.push(...replay.pivotAdditions)
    editJournal.definedNames.dirty = replay.definedNamesState !== null
  }

  const definedNamesState = replay?.definedNamesState
  const installedFile =
    definedNamesState === null || definedNamesState === undefined
      ? file
      : {
          ...file,
          definedNames: [
            ...definedNamesState.names,
            ...file.definedNames.filter((defined) => preservedNames.has(defined.name)),
          ],
        }

  return {
    file: installedFile,
    editJournal,
    uninstalledDefinedNames: preservedNames,
  }
}
