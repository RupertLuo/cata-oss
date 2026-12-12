import { Editor } from '@tiptap/core'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { describe, expect, it } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { docStyleCss } from '../src/renderer/doc-style-css'

describe('explicit paragraph overrides', () => {
  it('keeps zero indents through style inheritance, browser rendering, editing and saving', async () => {
    const source = await buildDocx({
      extraStylesXml:
        '<w:style w:type="paragraph" w:styleId="Indented"><w:name w:val="Indented"/>' +
        '<w:pPr><w:ind w:left="360" w:right="240" w:firstLine="480"/></w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Flush"><w:name w:val="Flush"/>' +
        '<w:basedOn w:val="Indented"/><w:pPr><w:ind w:left="0" w:right="0" w:firstLine="0"/></w:pPr></w:style>',
      bodyXml:
        '<w:p><w:pPr><w:pStyle w:val="Indented"/><w:ind w:left="0" w:right="0" w:firstLine="0"/></w:pPr><w:r><w:t>75.0%</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Flush"/></w:pPr><w:r><w:t>东区</w:t></w:r></w:p>',
    })
    const parsed = await parseDocx(source)
    expect(parsed.blocks[0].format).toMatchObject({ indentLeft: 0, indentRight: 0, indentFirstLine: 0 })
    expect(parsed.styles.get('Flush')?.display).toMatchObject({
      indentLeftTwips: 0, indentRightTwips: 0, indentFirstLineTwips: 0,
    })
    Object.defineProperty(globalThis, 'CSS', { value: { escape: (s: string) => s }, configurable: true })
    const css = docStyleCss(parsed)
    expect(css).toContain('text-indent:0.0pt')
    const editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks, parsed.styles, parsed.docDefaults) as never })
    try {
      const p = editor.view.dom.querySelector('p')!
      expect(p.style.textIndent).toBe('0pt')
      expect(p.style.marginInlineStart).toBe('0pt')
      expect(p.style.marginInlineEnd).toBe('0pt')
      editor.commands.insertContentAt(1, '已核对：')
      const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
      const reopened = await parseDocx(await saveDocx(parsed, plan.saveBlocks))
      expect(reopened.blocks[0].runs?.map((run) => run.text).join('')).toContain('已核对：75.0%')
      expect(reopened.blocks[0].format).toMatchObject({ indentLeft: 0, indentRight: 0, indentFirstLine: 0 })
      expect(reopened.styles.get('Flush')?.display?.indentFirstLineTwips).toBe(0)
    } finally { editor.destroy() }
  })
})
