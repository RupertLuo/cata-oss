import type { Editor } from '@tiptap/core'
import { isSafeEditableInlineFieldInstruction } from '@genoffice/docx-engine'
import { newFieldInstanceId } from './marks'

/** Insert one application-created editable field without allowing adjacent instances to merge. */
export function insertEditableField(
  editor: Editor,
  instruction: string,
  displayText: string,
): boolean {
  if (!isSafeEditableInlineFieldInstruction(instruction)) return false
  return editor
    .chain()
    .focus()
    .insertContent({
      type: 'text',
      text: displayText,
      marks: [
        {
          type: 'instrField',
          attrs: { instr: instruction, instanceId: newFieldInstanceId() },
        },
      ],
    })
    .unsetMark('instrField')
    .run()
}
