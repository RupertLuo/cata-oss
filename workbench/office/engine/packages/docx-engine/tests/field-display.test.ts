import { describe, expect, it } from 'vitest'
import {
  generateParagraphXml,
  generateTocFieldXml,
  parseDocx,
  type GenerateContext,
} from '../src/index'
import { buildDocx } from './helpers/build-docx'

const GEN_CTX: GenerateContext = {
  headingStyleIds: new Map(),
  allocateHyperlinkRel: () => 'rId999',
}

// TOC entry paragraph as Word writes it: TOC field begin + hyperlink entry
// with a dot-leader tab and a nested PAGEREF field for the page number.
const TOC_ENTRY_PARAGRAPH =
  '<w:p><w:pPr><w:pStyle w:val="TOC1"/>' +
  '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9350"/></w:tabs></w:pPr>' +
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:hyperlink w:anchor="_Toc1" w:history="1">' +
  '<w:r><w:t>第一章 概述</w:t></w:r>' +
  '<w:r><w:tab/></w:r>' +
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> PAGEREF _Toc1 \\h </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:r><w:t>2</w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
  '</w:hyperlink></w:p>'

const FIELD_END_PAGEBREAK_PARAGRAPH =
  '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:br w:type="page"/></w:r></w:p>'

const PAGE_FIELD_PARAGRAPH =
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:r><w:t>- 8 -</w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'

const COMPLEX_CITATION_PARAGRAPH = String.raw`<w:p>
  <w:pPr><w:pStyle w:val="166"/><w:spacing w:after="120" w:line="432" w:lineRule="auto"/><w:ind w:firstLine="480"/><w:jc w:val="both"/></w:pPr>
  <w:r><w:rPr><w:b/></w:rPr><w:t>第一，正文。</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> CITATION src_s037 \m src_s039 \l 2052 </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:t>[37, 39]</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
</w:p>`

const HYPERLINK_WRAPPED_CITATION_PARAGRAPH = String.raw`<w:p>
  <w:r><w:t>正文。</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.invalid/source" \o "source" </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> CITATION src_s037 \l 2052 </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:t>[37]</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
</w:p>`

const STANDALONE_HYPERLINK_FIELD_PARAGRAPH = String.raw`<w:p>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.invalid/" </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:t>multi-</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>run</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
</w:p>`

const LONG_BIBLIOGRAPHY_FIELD_PARAGRAPH = String.raw`<w:p>
  <w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> BIBLIOGRAPHY </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.invalid/first" </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:t>[1] First entry.</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
  <w:r><w:br/></w:r>
  <w:r><w:t>[2] Second entry.</w:t><w:br/></w:r>
  <w:r><w:t>[3] Third entry.</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
</w:p>`

describe('field paragraph display model', () => {
  it('TOC entry becomes a tocLine with title, page number and level', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: TOC_ENTRY_PARAGRAPH }))
    const block = doc.blocks[0]
    expect(block.type).toBe('passthrough')
    expect(block.fieldDisplay).toEqual({
      kind: 'tocLine',
      left: '第一章 概述',
      right: '2',
      level: 1,
      anchor: '_Toc1',
    })
  })

  it('field-end + page break paragraph shows as a pageBreak marker', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: FIELD_END_PAGEBREAK_PARAGRAPH }))
    expect(doc.blocks[0].fieldDisplay).toEqual({ kind: 'pageBreak' })
  })

  it('PAGE field paragraphs collapse into an editable inline field run (cached result as display text)', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: PAGE_FIELD_PARAGRAPH }))
    expect(doc.blocks[0].type).toBe('paragraph')
    expect(doc.blocks[0].runs?.[0]).toMatchObject({ text: '- 8 -', instrField: 'PAGE' })
  })

  it('keeps complex CITATION fields inline with paragraph and run formatting intact', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: COMPLEX_CITATION_PARAGRAPH }))
    const block = doc.blocks[0]

    expect(block.type).toBe('paragraph')
    expect(block.styleId).toBe('166')
    expect(block.format).toMatchObject({
      align: 'justify',
      lineSpacing: 1.8,
      lineRawTwips: 432,
      lineRule: 'auto',
      spaceAfter: 120,
      indentFirstLine: 480,
    })
    expect(block.runs?.[0]).toMatchObject({ text: '第一，正文。', bold: true })
    expect(block.runs?.[1]).toEqual({
      text: '[37, 39]',
      instrField: String.raw`CITATION src_s037 \m src_s039 \l 2052`,
      fieldInstanceId: 'field-1',
    })

    if (!block.runs) throw new Error('expected parsed citation runs')
    const generated = generateParagraphXml(
      {
        type: 'paragraph',
        ...(block.styleId ? { styleId: block.styleId } : {}),
        ...(block.format ? { format: block.format } : {}),
        ...(block.rawPPr !== undefined ? { rawPPr: block.rawPPr } : {}),
        runs: block.runs,
      },
      GEN_CTX,
    )
    expect(generated).toContain('<w:pStyle w:val="166"/>')
    expect(generated).toContain('<w:spacing w:after="120" w:line="432" w:lineRule="auto"/>')
    expect(generated).toContain('<w:ind w:firstLine="480"/>')
    expect(generated).toContain('<w:jc w:val="both"/>')
    expect(generated).toContain('<w:fldChar w:fldCharType="begin"/>')
    expect(generated).toContain(
      String.raw`<w:instrText xml:space="preserve"> CITATION src_s037 \m src_s039 \l 2052 </w:instrText>`,
    )
    expect(generated).toContain('<w:fldChar w:fldCharType="separate"/>')
    expect(generated).toContain('<w:t xml:space="preserve">[37, 39]</w:t>')
    expect(generated).toContain('<w:fldChar w:fldCharType="end"/>')

    const reparsed = await parseDocx(await buildDocx({ bodyXml: generated }))
    expect(reparsed.blocks[0].runs?.[1]).toEqual({
      text: '[37, 39]',
      instrField: String.raw`CITATION src_s037 \m src_s039 \l 2052`,
      fieldInstanceId: 'field-1',
    })
  })

  it('keeps a HYPERLINK-wrapped CITATION editable and regenerates both field layers', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: HYPERLINK_WRAPPED_CITATION_PARAGRAPH }))
    const block = doc.blocks[0]

    expect(block.type).toBe('paragraph')
    expect(block.runs).toEqual([
      { text: '正文。' },
      {
        text: '[37]',
        instrField: String.raw`CITATION src_s037 \l 2052`,
        fieldInstanceId: 'field-2',
        fieldWrapperInstr: String.raw`HYPERLINK "https://example.invalid/source" \o "source"`,
        fieldWrapperInstanceId: 'field-1',
      },
    ])

    const generated = generateParagraphXml({ type: 'paragraph', runs: block.runs ?? [] }, GEN_CTX)
    expect(generated.match(/w:fldCharType="begin"/g)).toHaveLength(2)
    expect(generated).toContain(
      String.raw`<w:instrText xml:space="preserve"> HYPERLINK "https://example.invalid/source" \o "source" </w:instrText>`,
    )
    expect(generated).toContain(
      String.raw`<w:instrText xml:space="preserve"> CITATION src_s037 \l 2052 </w:instrText>`,
    )
    expect(generated.match(/w:fldCharType="end"/g)).toHaveLength(2)

    const reparsed = await parseDocx(await buildDocx({ bodyXml: generated }))
    expect(reparsed.blocks[0].runs).toEqual(block.runs)
  })

  it('keeps an arbitrary standalone HYPERLINK field protected', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: STANDALONE_HYPERLINK_FIELD_PARAGRAPH }))
    expect(doc.blocks[0].type).toBe('passthrough')
  })

  it('keeps a long BIBLIOGRAPHY result as flowing paragraph text', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: LONG_BIBLIOGRAPHY_FIELD_PARAGRAPH }))
    const block = doc.blocks[0]

    expect(block.type).toBe('paragraph')
    expect(block.format).toMatchObject({ lineSpacing: 1.5, lineRawTwips: 360 })
    expect(block.runs).toEqual([
      {
        text: '[1] First entry.',
        instrField: 'BIBLIOGRAPHY',
        fieldInstanceId: 'field-1',
        fieldInnerInstrs: [String.raw`HYPERLINK "https://example.invalid/first"`],
        fieldInnerInstanceIds: ['field-2'],
      },
      {
        text: '\n[2] Second entry.\n[3] Third entry.',
        instrField: 'BIBLIOGRAPHY',
        fieldInstanceId: 'field-1',
      },
    ])

    const generated = generateParagraphXml(
      {
        type: 'paragraph',
        ...(block.format ? { format: block.format } : {}),
        runs: block.runs ?? [],
      },
      GEN_CTX,
    )
    expect(generated.match(/w:fldCharType="begin"/g)).toHaveLength(2)
    expect(generated.match(/w:fldCharType="end"/g)).toHaveLength(2)
    expect(generated).toContain(
      String.raw`<w:instrText xml:space="preserve"> BIBLIOGRAPHY </w:instrText>`,
    )
    expect(generated).toContain(
      String.raw`<w:instrText xml:space="preserve"> HYPERLINK "https://example.invalid/first" </w:instrText>`,
    )
    const reparsed = await parseDocx(await buildDocx({ bodyXml: generated }))
    expect(reparsed.blocks[0].runs).toEqual(block.runs)
  })

  it.each([
    ['PAGE', 'PAGE', (result: string) => result],
    ['CITATION', 'CITATION same_source', (result: string) => result],
    [
      'HYPERLINK',
      'PAGE',
      (result: string) =>
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.invalid/same" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`,
    ],
    [
      'BIBLIOGRAPHY',
      'BIBLIOGRAPHY',
      (result: string) =>
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.invalid/same" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`,
    ],
  ])('keeps adjacent identical %s field instances separate', async (_label, instruction, wrap) => {
    const result = '<w:r><w:t>X</w:t></w:r>'
    const field = (cached: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> ${instruction} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${cached}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
    const instance = _label === 'HYPERLINK' ? wrap(field(result)) : field(wrap(result))
    const bodyXml = `<w:p>${instance}${instance}</w:p>`
    const doc = await parseDocx(await buildDocx({ bodyXml }))
    const runs = doc.blocks[0].runs ?? []

    expect(runs).toHaveLength(2)
    expect(runs[0].fieldInstanceId).not.toBe(runs[1].fieldInstanceId)

    const generated = generateParagraphXml({ type: 'paragraph', runs }, GEN_CTX)
    expect(generated.match(/w:fldCharType="begin"/g)).toHaveLength(
      _label === 'PAGE' || _label === 'CITATION' ? 2 : 4,
    )
    expect(generated.match(/w:fldCharType="end"/g)).toHaveLength(
      _label === 'PAGE' || _label === 'CITATION' ? 2 : 4,
    )
    const reparsed = await parseDocx(await buildDocx({ bodyXml: generated }))
    expect(reparsed.blocks[0].runs).toEqual(runs)
  })

  it.each([
    ['PAGE', 'PAGE', (result: string) => result],
    ['CITATION', 'CITATION same_source', (result: string) => result],
    [
      'HYPERLINK',
      'PAGE',
      (result: string) =>
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.invalid/same" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`,
    ],
    [
      'BIBLIOGRAPHY',
      'BIBLIOGRAPHY',
      (result: string) =>
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.invalid/same" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`,
    ],
  ])(
    'keeps identical %s fields distinct after joining their source paragraphs',
    async (_label, instruction, wrap) => {
      const result = '<w:r><w:t>X</w:t></w:r>'
      const field = (cached: string) =>
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> ${instruction} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${cached}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
      const instance = _label === 'HYPERLINK' ? wrap(field(result)) : field(wrap(result))
      const doc = await parseDocx(
        await buildDocx({ bodyXml: `<w:p>${instance}</w:p><w:p>${instance}</w:p>` }),
      )
      const runs = [...(doc.blocks[0].runs ?? []), ...(doc.blocks[1].runs ?? [])]

      expect(runs).toHaveLength(2)
      expect(runs[0].fieldInstanceId).not.toBe(runs[1].fieldInstanceId)
      const generated = generateParagraphXml({ type: 'paragraph', runs }, GEN_CTX)
      expect(generated.match(/w:fldCharType="begin"/g)).toHaveLength(
        _label === 'PAGE' || _label === 'CITATION' ? 2 : 4,
      )
      const reparsed = await parseDocx(await buildDocx({ bodyXml: generated }))
      expect(reparsed.blocks[0].runs).toEqual(runs)
    },
  )

  it('TOC entry carries its hyperlink anchor for click-to-jump', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: TOC_ENTRY_PARAGRAPH }))
    expect(doc.blocks[0].fieldDisplay?.anchor).toBe('_Toc1')
  })
})

describe('generateTocFieldXml', () => {
  const entries = [
    { level: 1, text: '第一章 概述' },
    { level: 2, text: '1.1 背景 <特殊&字符>' },
    { level: 1, text: '第二章 分析' },
  ]

  it('emits a dirty TOC field spanning one paragraph per entry', () => {
    const frags = generateTocFieldXml(entries)
    expect(frags).toHaveLength(3)
    // field structure: dirty begin + instruction in the first, single end in the last
    expect(frags[0]).toContain('w:fldCharType="begin" w:dirty="true"')
    expect(frags[0]).toContain(' TOC \\o "1-2" \\h \\z \\u ')
    expect(frags[0]).toContain('<w:pStyle w:val="TOC1"/>')
    expect(frags[1]).toContain('<w:pStyle w:val="TOC2"/>')
    expect(frags[1]).toContain('&lt;特殊&amp;字符&gt;')
    expect(frags[2]).toContain('w:fldCharType="end"')
    const joined = frags.join('')
    expect(joined.match(/w:fldCharType="end"/g)).toHaveLength(1)
    expect(joined.match(/w:fldCharType="begin"/g)).toHaveLength(1)
  })

  it('round-trips through the parser as tocLine display blocks', async () => {
    const doc = await parseDocx(await buildDocx({ bodyXml: generateTocFieldXml(entries).join('') }))
    const visible = doc.blocks.filter((b) => !b.hidden)
    expect(visible).toHaveLength(3)
    for (const [i, block] of visible.entries()) {
      expect(block.type).toBe('passthrough')
      expect(block.fieldDisplay?.kind).toBe('tocLine')
      expect(block.fieldDisplay?.left).toBe(entries[i].text)
      expect(block.fieldDisplay?.level).toBe(entries[i].level)
    }
  })
})
