import type { ICellData, IRange } from '@univerjs/core'
import { SetRangeValuesMutation } from '@univerjs/sheets'
import type { UniverRuntime, UniverWorksheet } from './univer-state'

/** Hydrate a bounded source viewport through the engine's data mutation, not an edit command.
 * Workbook edit permissions remain disabled; this does not create undo entries or write the file. */
export function hydrateSourceRange(runtime: UniverRuntime, worksheet: UniverWorksheet, range: IRange, matrix: ICellData[][] | null): void {
  const cellValue: Record<number, Record<number, ICellData | null>> = {}
  for (let row = range.startRow; row <= range.endRow; row++) {
    const values: Record<number, ICellData | null> = {}
    for (let column = range.startColumn; column <= range.endColumn; column++) {
      values[column] = matrix?.[row - range.startRow]?.[column - range.startColumn] ?? null
    }
    cellValue[row] = values
  }
  const installed = runtime.univerAPI.syncExecuteCommand(SetRangeValuesMutation.id, {
    unitId: runtime.univerAPI.getActiveWorkbook()!.getId(), subUnitId: worksheet.getSheetId(), cellValue,
  })
  if (!installed) throw new Error('Unable to load source cells into the read-only workbook.')
}
