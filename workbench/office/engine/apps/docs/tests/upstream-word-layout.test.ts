// Owner: Cata Office import/render/save. Fixtures are synthetic and owned here.
// Regression command: pnpm --dir office/engine/apps/docs exec vitest run tests/upstream-word-layout.test.ts
// jsdom verifies document semantics and live decorations; real Cata/Word comparison covers pixels.
import { Editor } from '@tiptap/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { docStyleCss, docThemeCss } from '../src/renderer/doc-style-css'

const editors: Editor[] = []
beforeEach(() => vi.stubGlobal('CSS', { escape: (s: string) => s }))
afterEach(() => vi.unstubAllGlobals())
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()))
const paragraph = (text: string, pr = '') =>
  `<w:p><w:pPr>${pr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
async function open(body: string, normal = '') {
  const zip = await JSZip.loadAsync(await buildDocx({ bodyXml: body }))
  if (normal)
    zip.file(
      'word/styles.xml',
      (await zip.file('word/styles.xml')!.async('string')).replace(
        '<w:name w:val="Normal"/>',
        `<w:name w:val="Normal"/>${normal}`,
      ),
    )
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  const parsed = await parseDocx(bytes)
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: blocksToPmDoc(parsed.blocks, parsed.styles, parsed.docDefaults) as never,
  })
  editors.push(editor)
  return { bytes, parsed, editor }
}
const pads = (editor: Editor) => editor.view.dom.querySelectorAll('.doc-autospace-pad').length

describe('selective upstream Word layout adoption', () => {
  it('keeps repaired table widths through real editor conversion and cell edits', async () => {
    const cell = (text: string, width: number, span = 1) =>
      `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/><w:gridSpan w:val="${span}"/></w:tcPr>${paragraph(text)}</w:tc>`
    const { bytes, parsed, editor } = await open(
      '<w:tbl><w:tblGrid><w:gridCol w:w="10"/><w:gridCol w:w="2990"/><w:gridCol w:w="2000"/></w:tblGrid>' +
        `<w:tr>${cell('label', 3000, 2)}${cell('value', 2000)}</w:tr>` +
        `<w:tr>${cell('pending', 3000)}${cell('260', 2000)}</w:tr></w:tbl>`,
    )
    expect(parsed.blocks[0].table?.colWidthsTwips).toEqual([3000, 2000])
    const original = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(original.changedCount).toBe(0)
    expect(await saveDocx(parsed, original.saveBlocks)).toEqual(bytes)
    let editAt = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'pending') editAt = pos + node.nodeSize
    })
    expect(editAt).toBeGreaterThan(0)
    editor.commands.insertContentAt(editAt, '!')
    const changed = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const reopened = await parseDocx(await saveDocx(parsed, changed.saveBlocks))
    expect(reopened.blocks[0].table?.colWidthsTwips).toEqual([3000, 2000])
    expect(reopened.blocks[0].table?.rows[1][0].paras).toEqual(['pending!'])
  })

  it('adds presentation-only spacing across runs and follows typing/undo', async () => {
    const { bytes, parsed, editor } = await open(
      '<w:p><w:r><w:t>中文</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r><w:r><w:t>研究12</w:t></w:r></w:p>',
    )
    expect(pads(editor)).toBe(3)
    expect(editor.state.doc.textContent).toBe('中文A研究12')
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(plan.changedCount).toBe(0)
    expect(await saveDocx(parsed, plan.saveBlocks)).toEqual(bytes)
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '中')
    expect(pads(editor)).toBe(4)
    editor.commands.undo()
    expect(pads(editor)).toBe(3)
  })

  it('keeps DE and DN independent through paragraph edit/save/reopen', async () => {
    const { parsed, editor } = await open(
      paragraph('中A文1中', '<w:autoSpaceDE w:val="0"/><w:autoSpaceDN/>'),
    )
    expect(pads(editor)).toBe(2)
    expect(parsed.blocks[0].format).toMatchObject({ autoSpaceDE: false, autoSpaceDN: true })
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '!')
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const reopened = await parseDocx(await saveDocx(parsed, plan.saveBlocks))
    expect(reopened.blocks[0].format).toMatchObject({ autoSpaceDE: false, autoSpaceDN: true })
    expect(reopened.blocks[0].runs?.map((r) => r.text).join('')).toBe('中A文1中!')
  })

  it('inherits Normal autospace without saving it as direct formatting', async () => {
    const { parsed, editor } = await open(
      paragraph('中A文1中'),
      '<w:pPr><w:autoSpaceDE w:val="0"/><w:autoSpaceDN w:val="0"/></w:pPr>',
    )
    expect(pads(editor)).toBe(0)
    expect(editor.state.doc.firstChild?.attrs.displayAutoSpaceDE).toBe(false)
    expect(editor.state.doc.firstChild?.attrs.autoSpaceDE).toBeNull()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '!')
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const reopened = await parseDocx(await saveDocx(parsed, plan.saveBlocks))
    expect(reopened.blocks[0].format?.autoSpaceDE).toBeUndefined()
  })

  it('handles supplementary Han and skips punctuation, whitespace and hard breaks', async () => {
    const { editor } = await open(
      '<w:p><w:r><w:t>𠀀A，1 中 B</w:t><w:br/><w:t>文</w:t></w:r></w:p>',
    )
    expect(pads(editor)).toBe(1)
  })

  it('uses the declared default style font and spacing on unstyled paragraphs', async () => {
    const { parsed, editor } = await open(
      paragraph('中文 abc'),
      '<w:pPr><w:jc w:val="center"/><w:spacing w:line="360" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="KaiTi"/><w:sz w:val="24"/></w:rPr>',
    )
    expect(editor.state.doc.firstChild?.attrs.displayLineSpacing).toBe(1.5)
    expect(editor.state.doc.firstChild?.attrs.styleId).toBe('Normal')
    expect(docStyleCss(parsed).split('}')[0]).toContain('font-size:12pt')
    expect(docStyleCss(parsed)).toMatch(/:not\(\[data-style\]\)[^{]*\{[^}]*text-align:center/)
    expect(editor.view.dom.querySelector('[data-display-font="KaiTi"]')).not.toBeNull()
  })

  it('does not let theme palette paint headings or override a declared body face', () => {
    const css = docThemeCss({ minor: 'Aptos', major: 'Cambria' }, { accent1: '123456' }, true)
    expect(css).not.toContain("font-family:'Aptos'")
    expect(css).toContain('--theme-accent:#123456')
    expect(css).not.toMatch(/h[1-6][^{]*\{[^}]*color:/)
  })
})
