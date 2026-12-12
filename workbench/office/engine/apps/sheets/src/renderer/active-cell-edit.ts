/**
 * Commit Univer's transient in-cell editor before a durable operation.
 *
 * The editor text is not part of the workbook mutation journal until this
 * finishes, therefore returning false is intentionally fail-closed: callers
 * must keep the document open rather than saving stale bytes or closing it.
 */
export interface ActiveCellEditor {
  isCellEditing?(): boolean
  endEditingAsync?(save: boolean): Promise<boolean>
}

export async function commitActiveCellEdit(editor: ActiveCellEditor | null): Promise<boolean> {
  if (!editor?.isCellEditing?.()) return true
  if (typeof editor.endEditingAsync !== 'function') return false
  const committed = await editor.endEditingAsync(true)
  return committed === true && editor.isCellEditing?.() !== true
}
