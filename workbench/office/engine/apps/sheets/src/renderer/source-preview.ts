import type {} from '@univerjs/sheets-ui/facade'
import type { ActiveWorkbook, UniverWorksheet } from './univer-state'

export class SourceAnchorError extends Error {}

/** Use editor selection and scrolling, without changing source cells for highlighting. */
export function selectSourceCell(workbook: ActiveWorkbook, anchor: { sheet?: string; row?: number; column?: number } | null | undefined): { worksheet: UniverWorksheet; highlight: { dispose(): void } } | null {
  if (!anchor?.row) return null
  const sheets = workbook.getSheets()
  const sheet = anchor.sheet === undefined ? sheets.length === 1 ? sheets[0] : undefined : sheets.find(sheet => sheet.getSheetName() === anchor.sheet)
  if (!sheet || sheet.isSheetHidden()) throw new SourceAnchorError('未找到引用的工作表；未猜测位置。')
  const row = anchor.row - 1, column = (anchor.column ?? 1) - 1
  if (row >= sheet.getMaxRows() || column >= sheet.getMaxColumns()) throw new SourceAnchorError('引用位置超出工作表范围。')
  workbook.setActiveSheet(sheet)
  const range = sheet.getRange(row, column, 1, anchor.column === undefined ? sheet.getMaxColumns() : 1)
  sheet.setActiveRange(range)
  sheet.scrollToCell(row, column)
  return { worksheet: sheet, highlight: range.highlight({ stroke: '#b48b20', fill: 'rgba(233,188,65,0.24)', strokeWidth: 2 }) }
}
