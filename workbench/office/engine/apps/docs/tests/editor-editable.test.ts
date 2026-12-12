import { Editor } from '@tiptap/core'
import { describe, expect, it } from 'vitest'
import { setEditorEditable } from '../src/renderer/editor/editable'
import { editorExtensions } from '../src/renderer/editor/extensions'

// Regression: actual TipTap update events, synthetic document, no native file access.
// Host initialization/read mode/teardown may change permissions; only content edits are dirty.
describe('editor editability', () => {
  it('keeps loaded content clean through permission changes and still reports real edits', () => {
    let dirty = false
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            attrs: { docxIndex: 0 },
            content: [{ type: 'text', text: 'Synthetic meeting minutes' }],
          },
        ],
      },
      onUpdate: () => {
        dirty = true
      },
    })
    try {
      for (const editable of [false, true, false, true]) {
        setEditorEditable(editor, editable)
        expect(editor.isEditable).toBe(editable)
        expect(dirty).toBe(false)
      }

      editor.commands.insertContentAt(1, 'Edited ')
      expect(dirty).toBe(true)
      expect(editor.getText()).toContain('Edited Synthetic meeting minutes')

      setEditorEditable(editor, false)
      expect(dirty).toBe(true)
    } finally {
      editor.destroy()
    }
  })
})
