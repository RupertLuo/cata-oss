import { Editor } from '@tiptap/core'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'

describe('fonts after browser DOM editing', () => {
  it.each([
    ['ascii', 'before', 'FY2025 reviewed operating snapshot'],
    ['eastAsia', '原始正文', '复核后的经营情况'],
  ])('keeps %s presentation variables out of saved OOXML', async (script, initial, edited) => {
    const source = await buildDocx({
      bodyXml:
        `<w:p><w:r><w:t>${initial}</w:t></w:r>` +
        '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="Arial"/></w:rPr>' +
        '<w:t>direct-font-tail</w:t></w:r></w:p>',
    })
    const parsed = await parseDocx(source)
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks) as never,
    })
    try {
      // A toolbar override can coexist with an inherited display-font mark.
      editor.commands.setTextSelection({ from: initial.length + 1, to: initial.length + 17 })
      editor.commands.setMark('docTextStyle', { font: 'Arial', displayFont: 'Calibri' })
      // Browser edits can reparse the actual decorated DOM, unlike getHTML(), which
      // serializes the model and excludes presentation-only inline decorations.
      const editedDom = editor.view.dom.cloneNode(true) as HTMLElement
      const live = editedDom.querySelector<HTMLElement>(`[data-live-line-factor="${script}"]`)!
      expect(live.style.fontFamily).toContain('var(--doc-')
      live.textContent = edited
      editor.commands.setContent(editedDom.innerHTML)

      const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
      expect(plan.changedCount).toBeGreaterThan(0)
      const saved = await saveDocx(parsed, plan.saveBlocks)
      const zip = await JSZip.loadAsync(saved)
      const xml = await zip.file('word/document.xml')!.async('string')
      expect(xml).toContain(edited)
      expect(xml).not.toContain('var(')
      expect(xml).toContain('w:ascii="Arial"')

      const reopened = await parseDocx(saved)
      const runs = reopened.blocks.flatMap((block) => block.runs ?? [])
      expect(runs.find((run) => run.text === edited)?.font).toBeUndefined()
      expect(runs.find((run) => run.text === 'direct-font-tail')?.font).toBe('Arial')
    } finally {
      editor.destroy()
    }
  })
})
