import { ICommandService } from '@univerjs/core'
import { SetSelectionsOperation, SheetsSelectionsService, type ISelectionWithStyle } from '@univerjs/sheets'
import { SetScrollOperation, SetZoomRatioOperation } from '@univerjs/sheets-ui'
import type { UniverRuntime, UniverWorksheet } from './univer-state'

export interface WorkbookOpenOptions {
  /** Only the save owner requests this; opening another file starts a fresh view. */
  readonly preserveView?: boolean
}

export interface WorkbookSaveView {
  readonly activeSheetId: string
  readonly zoomBySheet: ReadonlyMap<string, number>
  readonly selections: readonly ISelectionWithStyle[]
  readonly scroll: {
    readonly sheetViewStartRow: number
    readonly sheetViewStartColumn: number
    readonly offsetX: number
    readonly offsetY: number
  }
}

/** Called immediately before replacing the current workbook, never at save start. */
export function captureWorkbookSaveView(
  runtime: UniverRuntime | null,
  options?: WorkbookOpenOptions,
  pending?: WorkbookSaveView | null,
): WorkbookSaveView | null {
  if (!options?.preserveView) return null
  // Phase two can reopen before phase one's renderer is ready. Its temporary
  // default view has not replaced the user's view, so carry the pending one.
  if (pending) return pending
  if (!runtime) return null
  try {
    const workbook = runtime.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getActiveSheet()
    if (!workbook || !worksheet) return null
    const zoomBySheet = new Map(workbook.getSheets().map((sheet) => [sheet.getSheetId(), sheet.getZoom()]))
    const selections = runtime.univer.__getInjector().get(SheetsSelectionsService).getCurrentSelections()
    const scroll = worksheet.getScrollState()
    return {
      activeSheetId: worksheet.getSheetId(), zoomBySheet,
      selections: structuredClone(selections),
      scroll: {
        sheetViewStartRow: scroll.sheetViewStartRow,
        sheetViewStartColumn: scroll.sheetViewStartColumn,
        offsetX: scroll.offsetX, offsetY: scroll.offsetY,
      },
    }
  } catch {
    // A first open without a rendered workbook has no view to preserve.
    return null
  }
}

/** null asks the existing startup lifecycle to retry after controllers register. */
export function restoreWorkbookSaveView(
  runtime: UniverRuntime,
  view: WorkbookSaveView,
): { worksheet: UniverWorksheet; restored: boolean } | null {
  try {
    const workbook = runtime.univerAPI.getActiveWorkbook()
    if (!workbook) return null
    const sheets = workbook.getSheets()
    const target = sheets.find((sheet) => sheet.getSheetId() === view.activeSheetId && !sheet.isSheetHidden())
    const current = workbook.getActiveSheet()
    const worksheet = target ?? (current && !current.isSheetHidden() ? current : sheets.find((sheet) => !sheet.isSheetHidden()))
    if (!worksheet) return null
    const commands = runtime.univer.__getInjector().get(ICommandService)
    // These existing operations update both model and renderer; they do not
    // enter the edit journal or change any saved cell/formula content.
    for (const sheet of sheets) {
      const zoom = view.zoomBySheet.get(sheet.getSheetId())
      if (zoom === undefined || !Number.isFinite(zoom) || zoom < 0.1 || zoom > 4) continue
      if (!commands.syncExecuteCommand(SetZoomRatioOperation.id, {
        unitId: workbook.getId(), subUnitId: sheet.getSheetId(), zoomRatio: zoom,
      })) return null
    }
    workbook.setActiveSheet(worksheet)
    if (!target) return { worksheet, restored: false }
    const rows = worksheet.getMaxRows()
    const columns = worksheet.getMaxColumns()
    const selections = view.selections.filter(({ range }) =>
      range.startRow >= 0 && range.startColumn >= 0 &&
      range.endRow < rows && range.endColumn < columns,
    )
    if (selections.length > 0 && !commands.syncExecuteCommand(SetSelectionsOperation.id, {
      unitId: workbook.getId(), subUnitId: worksheet.getSheetId(),
      // Cell coordinates survive a save; the digest-based workbook ID does not.
      selections: structuredClone(selections).map((selection) => ({
        ...selection,
        range: { ...selection.range, unitId: workbook.getId(), sheetId: worksheet.getSheetId() },
      })), reveal: false,
    })) return null
    const scroll = view.scroll
    if (!commands.syncExecuteCommand(SetScrollOperation.id, {
      unitId: workbook.getId(), sheetId: worksheet.getSheetId(),
      sheetViewStartRow: Math.min(Math.max(scroll.sheetViewStartRow, 0), rows - 1),
      sheetViewStartColumn: Math.min(Math.max(scroll.sheetViewStartColumn, 0), columns - 1),
      offsetX: scroll.offsetX, offsetY: scroll.offsetY,
    })) return null
    return { worksheet, restored: true }
  } catch {
    return null
  }
}
