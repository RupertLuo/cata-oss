import type { Editor } from '@tiptap/core'

/** Changing host or view permissions must not emit TipTap's synthetic content update. */
export function setEditorEditable(editor: Editor | null, editable: boolean): void {
  editor?.setEditable(editable, false)
}
