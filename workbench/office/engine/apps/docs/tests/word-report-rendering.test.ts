// Regression: imported paragraph styles and script fonts survive display/edit/save.
// Synthetic DOCX fixtures are owned here; jsdom proves semantics, not Word pixel parity.
// Run: pnpm --dir office/engine/apps/docs exec vitest run tests/word-report-rendering.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { docStyleCss } from '../src/renderer/doc-style-css'

const editors: Editor[] = []
beforeEach(() => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
})
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy())
  vi.unstubAllGlobals()
})
const fonts = '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="KaiTi"/>'
async function open() {
  const bytes = await buildDocx({
    extraStylesXml:
      '<w:style w:type="paragraph" w:styleId="Cover"><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="CoverChild"><w:basedOn w:val="Cover"/></w:style>',
    bodyXml:
      '<w:p><w:pPr><w:pStyle w:val="CoverChild"/></w:pPr><w:r><w:rPr>' +
      fonts +
      '</w:rPr><w:t>研究 Report 2026</w:t></w:r></w:p>',
  })
  const parsed = await parseDocx(bytes)
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: blocksToPmDoc(parsed.blocks, parsed.styles, parsed.docDefaults) as never,
  })
  editors.push(editor)
  return { bytes, parsed, editor }
}
describe('Word report rendering', () => {
  it('displays a single-paragraph TOC field from headings without changing its saved XML', async () => {
    const bytes = await buildDocx({
      bodyXml:
        '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\o &quot;1-2&quot; \\h \\u </w:instrText></w:r>' +
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Update this table.</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Market</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading3"/></w:pPr><w:r><w:t>Detail</w:t></w:r></w:p>',
    })
    const parsed = await parseDocx(bytes)
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks, parsed.styles, parsed.docDefaults) as never,
    })
    editors.push(editor)
    expect(
      [...editor.view.dom.querySelectorAll('.doc-toc-title')].map((e) => e.textContent),
    ).toEqual(['Overview', 'Market'])
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(plan.changedCount).toBe(0)
    expect(await saveDocx(parsed, plan.saveBlocks)).toEqual(bytes)
  })
  it('inherits paragraph alignment without turning it into direct formatting', async () => {
    const { parsed, editor } = await open()
    expect(parsed.styles.get('CoverChild')?.display).toMatchObject({ align: 'center' })
    expect(docStyleCss(parsed)).toMatch(/\[data-style="CoverChild"\][^}]*text-align:center/)
    expect(editor.state.doc.firstChild?.attrs.align).toBeNull()
  })
  it('preserves both script font slots through display and an edited paragraph', async () => {
    const { bytes, parsed, editor } = await open()
    expect(parsed.blocks[0].runs?.[0]).toMatchObject({
      font: 'KaiTi',
      fontAscii: 'Times New Roman',
    })
    const spans = [...editor.view.dom.querySelectorAll<HTMLElement>('[data-run-font]')]
    for (const span of spans) {
      expect(span.style.fontFamily.indexOf('KaiTi')).toBeLessThan(
        span.style.fontFamily.indexOf('Noto Serif CJK SC'),
      )
    }
    expect(
      spans.some(
        (s) =>
          s.textContent?.includes('Report') && s.style.fontFamily.startsWith('"Times New Roman"'),
      ),
    ).toBe(true)
    const unchanged = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(unchanged.changedCount).toBe(0)
    expect(await saveDocx(parsed, unchanged.saveBlocks)).toEqual(bytes)
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '!')
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const reopened = await parseDocx(await saveDocx(parsed, plan.saveBlocks))
    expect(
      reopened.blocks[0].runs?.every(
        (r) => r.font === 'KaiTi' && r.fontAscii === 'Times New Roman',
      ),
    ).toBe(true)
  })
})
