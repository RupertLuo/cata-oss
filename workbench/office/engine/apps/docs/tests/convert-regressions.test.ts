import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import type { Block, GeneratedBlock, Run } from '@genoffice/docx-engine'
import {
  blocksToPmDoc,
  inlineToRuns,
  pmDocToSavePlan,
  pmTableToModel,
  runsToInline,
  signatureOfBlock,
  signatureOfGenerated,
  type PmNode,
  tableModelToPmNode,
} from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { newFieldInstanceId } from '../src/renderer/editor/marks'

describe('inlineToRuns hard break after atomic runs', () => {
  it('does not append the break char to a footnote reference run', () => {
    const inline: PmNode[] = [
      { type: 'text', text: 'before' },
      { type: 'docNoteRef', attrs: { kind: 'footnote', id: '3', num: 3 } },
      { type: 'hardBreak' },
      { type: 'text', text: 'after' },
    ]
    const runs = inlineToRuns(inline)
    const refRun = runs.find((r) => r.noteRef)
    expect(refRun?.text).toBe('3')
    expect(runs.map((r) => r.text).join('')).toBe('before3\nafter')
  })

  it('does not append the break char to an inline math run', () => {
    const inline: PmNode[] = [
      { type: 'docInlineMath', attrs: { omml: '<m:oMath/>', text: 'x' } },
      { type: 'hardBreak', attrs: { pageBreak: true } },
    ]
    const runs = inlineToRuns(inline)
    expect(runs[0]).toEqual({ text: 'x', math: { omml: '<m:oMath/>' } })
    expect(runs[1]).toEqual({ text: '\f' })
  })
})

describe('nested editable field conversion', () => {
  it('keeps a HYPERLINK wrapper on a CITATION through ProseMirror JSON', () => {
    const runs = [
      {
        text: '[37]',
        instrField: String.raw`CITATION src_s037 \l 2052`,
        fieldInstanceId: 'field-2',
        fieldWrapperInstr: String.raw`HYPERLINK "https://example.invalid/source" \o "source"`,
        fieldWrapperInstanceId: 'field-1',
      },
    ]

    const inline = runsToInline(runs)
    expect(inline[0].marks).toContainEqual({
      type: 'instrField',
      attrs: {
        instr: String.raw`CITATION src_s037 \l 2052`,
        instanceId: 'field-2',
        wrapperInstr: String.raw`HYPERLINK "https://example.invalid/source" \o "source"`,
        wrapperInstanceId: 'field-1',
        innerInstrs: null,
        innerInstanceIds: null,
      },
    })
    expect(inlineToRuns(inline)).toEqual(runs)
  })

  it('keeps per-entry HYPERLINK fields inside a flowing BIBLIOGRAPHY field', () => {
    const runs = [
      {
        text: '[1] First source',
        instrField: 'BIBLIOGRAPHY',
        fieldInstanceId: 'field-1',
        fieldInnerInstrs: [String.raw`HYPERLINK "https://example.invalid/first"`],
        fieldInnerInstanceIds: ['field-2'],
      },
      {
        text: '\n[2] Second source',
        instrField: 'BIBLIOGRAPHY',
        fieldInstanceId: 'field-1',
      },
    ]

    const inline = runsToInline(runs)
    expect(inline[0].marks).toContainEqual({
      type: 'instrField',
      attrs: {
        instr: 'BIBLIOGRAPHY',
        instanceId: 'field-1',
        wrapperInstr: null,
        wrapperInstanceId: null,
        innerInstrs: [String.raw`HYPERLINK "https://example.invalid/first"`],
        innerInstanceIds: ['field-2'],
      },
    })
    expect(inlineToRuns(inline)).toEqual(runs)
  })

  it('keeps every field attribute through DOM clipboard serialization and parsing', () => {
    const attrs = {
      instr: 'BIBLIOGRAPHY',
      instanceId: 'field-1',
      wrapperInstr: 'HYPERLINK "outer"',
      wrapperInstanceId: 'field-0',
      innerInstrs: ['HYPERLINK "inner"'],
      innerInstanceIds: ['field-2'],
    }
    const first = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [{ type: 'text', text: 'cached', marks: [{ type: 'instrField', attrs }] }],
          },
        ],
      } as never,
    })
    const html = first.getHTML()
    const second = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: html,
    })

    expect(second.getJSON().content?.[0].content?.[0].marks?.[0].attrs).toMatchObject(attrs)
    first.destroy()
    second.destroy()
  })

  it('remaps all field identities per real ProseMirror paste while preserving one pasted multi-run field', () => {
    const fieldAttrs = {
      instr: 'BIBLIOGRAPHY',
      instanceId: 'field-source',
      wrapperInstr: 'HYPERLINK "outer"',
      wrapperInstanceId: 'field-wrapper-source',
      innerInstrs: ['HYPERLINK "inner"'],
      innerInstanceIds: ['field-inner-source'],
    }
    const source = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [
              { type: 'text', text: 'A', marks: [{ type: 'instrField', attrs: fieldAttrs }] },
              {
                type: 'text',
                text: 'B',
                marks: [{ type: 'instrField', attrs: fieldAttrs }, { type: 'bold' }],
              },
            ],
          },
        ],
      } as never,
    })
    const html = source.getHTML()
    const target = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    const paste = () => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          getData: (type: string) => (type === 'text/html' ? html : 'AB'),
          files: [],
        },
      })
      target.view.dom.dispatchEvent(event)
    }

    paste()
    paste()

    const attrs: Array<Record<string, unknown>> = []
    target.state.doc.descendants((node) => {
      if (!node.isText) return true
      const mark = node.marks.find((candidate) => candidate.type.name === 'instrField')
      if (mark) attrs.push(mark.attrs)
      return true
    })
    const counts = (key: string) =>
      attrs.reduce((map, item) => {
        const value = String(item[key])
        map.set(value, (map.get(value) ?? 0) + 1)
        return map
      }, new Map<string, number>())

    expect(attrs).toHaveLength(4)
    for (const key of ['instanceId', 'wrapperInstanceId']) {
      expect([...counts(key).values()].sort()).toEqual([2, 2])
      expect(counts(key).has(String(fieldAttrs[key as keyof typeof fieldAttrs]))).toBe(false)
    }
    const innerIds = attrs.map((item) => (item.innerInstanceIds as string[])[0])
    expect(new Set(innerIds)).toHaveLength(2)
    expect(innerIds).not.toContain(fieldAttrs.innerInstanceIds[0])

    source.destroy()
    target.destroy()
  })

  it('assigns separate identities to adjacent anonymous fields but keeps one anonymous multi-run field together', () => {
    expect(newFieldInstanceId()).not.toBe(newFieldInstanceId())
    const target = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    const html =
      '<p><span data-instr-field="PAGE">1</span>' +
      '<span data-instr-field="PAGE">2</span>' +
      '<span data-instr-field="CITATION source">A<b>B</b></span></p>'
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => (type === 'text/html' ? html : '12AB'), files: [] },
    })
    target.view.dom.dispatchEvent(event)

    const byText = new Map<string, string>()
    target.state.doc.descendants((node) => {
      if (!node.isText) return true
      const mark = node.marks.find((candidate) => candidate.type.name === 'instrField')
      if (mark) byText.set(node.text ?? '', String(mark.attrs.instanceId))
      return true
    })
    expect(byText.get('1')).not.toBe(byText.get('2'))
    expect(byText.get('A')).toBe(byText.get('B'))
    target.destroy()
  })

  it('strips dangerous external field instructions while preserving safe nested fields', () => {
    const target = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    const html =
      '<p><span data-instr-field="DDEAUTO cmd /c calc">danger</span>' +
      '<span data-instr-field="INCLUDETEXT https://evil.invalid">include</span>' +
      '<span data-instr-field="CITATION safe" data-field-wrapper-instr="HYPERLINK https://safe.invalid">safe</span></p>'
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        getData: (type: string) => (type === 'text/html' ? html : 'dangerincludesafe'),
        files: [],
      },
    })
    target.view.dom.dispatchEvent(event)

    const fields: Array<{ text: string; instr: string; wrapper: string | null }> = []
    target.state.doc.descendants((node) => {
      if (!node.isText) return true
      const mark = node.marks.find((candidate) => candidate.type.name === 'instrField')
      if (mark) {
        fields.push({
          text: node.text ?? '',
          instr: String(mark.attrs.instr),
          wrapper: mark.attrs.wrapperInstr ? String(mark.attrs.wrapperInstr) : null,
        })
      }
      return true
    })
    expect(target.state.doc.textContent).toContain('dangerincludesafe')
    expect(fields).toEqual([
      { text: 'safe', instr: 'CITATION safe', wrapper: 'HYPERLINK https://safe.invalid' },
    ])
    target.destroy()
  })
})

describe('explicit run formatting off', () => {
  const offRun = {
    text: 'off',
    bold: false,
    italic: false,
    underline: false,
    strike: false,
  } as const

  it('uses a styled PM mark that overrides inherited-on CSS and round-trips false', () => {
    const inline = runsToInline([offRun])
    const style = inline[0].marks?.find((mark) => mark.type === 'docTextStyle')
    expect(style?.attrs).toMatchObject({
      bold: false,
      italic: false,
      underline: false,
      strike: false,
    })
    expect(inlineToRuns(inline)).toEqual([offRun])

    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph', content: inline }] } as never,
    })
    const span = editor.view.dom.querySelector('span[data-run-bold="off"]') as HTMLElement
    expect(span.style.fontWeight).toBe('400')
    expect(span.style.fontStyle).toBe('normal')
    expect(span.style.textDecoration).toBe('none')
    editor.destroy()
  })

  it('does not merge false with undefined in signatures', () => {
    const base: Block = {
      id: 'b-off',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'off' }],
    }
    expect(signatureOfBlock(base)).not.toBe(signatureOfBlock({ ...base, runs: [offRun] }))
  })

  it('keeps explicit off in rich table-cell paragraphs', () => {
    const table = tableModelToPmNode({
      rows: [[{ paras: ['off'], richParas: [{ styleId: 'BoldDefault', runs: [offRun] }] }]],
    })
    const mark = table.content?.[0].content?.[0].content?.[0].content?.[0].marks?.find(
      (item) => item.type === 'docTextStyle',
    )
    expect(mark?.attrs?.bold).toBe(false)
    expect(pmTableToModel(table).rows[0][0].richParas?.[0].runs[0]).toMatchObject(offRun)
  })

  it('resolves paragraph and character decorations onto each run span with independent direct-off precedence', () => {
    const styles = new Map([
      [
        'DecoratedParagraph',
        {
          styleId: 'DecoratedParagraph',
          type: 'paragraph',
          display: { underline: true, strike: true },
        },
      ],
      [
        'StrikeCharacter',
        {
          styleId: 'StrikeCharacter',
          type: 'character',
          display: { underline: false, strike: true },
        },
      ],
    ])
    const block = {
      id: 'decorations',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      styleId: 'DecoratedParagraph',
      runs: [
        { text: 'underline-only', strike: false },
        { text: 'strike-only', underline: false },
        { text: 'character-direct-off', styleId: 'StrikeCharacter', strike: false },
      ],
    } as Block
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block], styles as never) as never,
    })
    const spans = Array.from(editor.view.dom.querySelectorAll<HTMLElement>('[data-run-decoration]'))

    expect(spans.map((span) => span.dataset.runDecoration)).toEqual([
      'underline',
      'line-through',
      'none',
    ])
    expect(spans.map((span) => span.textContent)).toEqual([
      'underline-only',
      'strike-only',
      'character-direct-off',
    ])
    expect(inlineToRuns(blocksToPmDoc([block], styles as never).content![0].content!)).toEqual(
      block.runs,
    )
    editor.destroy()
  })

  it('uses docDefaults as the fourth decoration layer and preserves direct false', () => {
    const block = {
      id: 'default-decorations',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'default' }, { text: 'off', underline: false, strike: false }],
    } as Block
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block], new Map(), { underline: true, strike: true }) as never,
    })
    const spans = [...editor.view.dom.querySelectorAll<HTMLElement>('[data-run-decoration]')]
    expect(spans.map((span) => span.dataset.runDecoration)).toEqual([
      'underline line-through',
      'none',
    ])
    expect(inlineToRuns(editor.getJSON().content![0].content! as never)).toEqual(block.runs)
    editor.destroy()
  })

  it('materializes docDefaults decorations on first input into an empty paragraph', () => {
    const empty = {
      id: 'empty-default-decorations',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [],
    } as Block
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([empty], new Map(), { underline: true, strike: true }) as never,
    })

    editor.commands.insertContent('typed')
    const typed = editor.state.doc.firstChild?.firstChild
    expect(typed?.marks.map((mark) => mark.type.name).sort()).toEqual(['strike', 'underline'])

    editor.commands.selectAll()
    editor.commands.setContent(
      blocksToPmDoc([empty], new Map(), { underline: true, strike: true }) as never,
    )
    editor.commands.insertContent({
      type: 'text',
      text: 'off',
      marks: [{ type: 'docTextStyle', attrs: { underline: false, strike: false } }],
    })
    const off = editor.state.doc.firstChild?.firstChild
    expect(off?.marks.map((mark) => mark.type.name)).toEqual(['docTextStyle'])
    expect(inlineToRuns(editor.getJSON().content![0].content! as never)).toEqual([
      { text: 'off', underline: false, strike: false },
    ])
    editor.destroy()
  })
})

describe('table paragraph effective styles', () => {
  it('keeps the default paragraph style on rich table paragraphs', () => {
    const block = {
      id: 'table-0',
      docxIndex: 0,
      type: 'table',
      originalXml: '<w:tbl/>',
      table: {
        rows: [
          [
            {
              paras: ['中文'],
              richParas: [
                {
                  styleId: 'Normal',
                  runs: [{ text: '中文', font: 'Kaiti SC', sizeHalfPoints: 21 }],
                },
              ],
            },
          ],
        ],
      },
    } as unknown as Block

    const paragraph = blocksToPmDoc([block]).content?.[0].content?.[0].content?.[0].content?.[0]
    expect(paragraph?.type).toBe('docParagraph')
    expect(paragraph?.attrs?.styleId).toBe('Normal')
  })
})

describe('paragraph format signatures', () => {
  const base: Block = {
    id: 'b0',
    type: 'paragraph',
    docxIndex: 0,
    originalXml: '<w:p/>',
    runs: [{ text: 'a' }],
  }

  it('detects lineRule/lineRawTwips differences', () => {
    const generated: GeneratedBlock = { type: 'paragraph', runs: [{ text: 'a' }] }
    const withRule = signatureOfBlock({
      ...base,
      format: { lineRule: 'exact', lineRawTwips: 480 },
    })
    const without = signatureOfGenerated(generated)
    expect(withRule).not.toBe(without)
    const matching = signatureOfGenerated({
      ...generated,
      format: { lineRule: 'exact', lineRawTwips: 480 },
    })
    expect(withRule).toBe(matching)
  })

  it('detects bidi differences', () => {
    const ltr = signatureOfBlock(base)
    const rtl = signatureOfBlock({ ...base, format: { bidi: true } })
    expect(ltr).not.toBe(rtl)
  })
})

describe('pasted copy of an anchored protected block', () => {
  it('materializes a duplicated image from its preview bytes instead of dropping it', () => {
    const block: Block = {
      id: 'b0',
      type: 'image',
      docxIndex: 0,
      originalXml: '<w:p><w:r><w:drawing/></w:r></w:p>',
      imageDataUrl: 'data:image/png;base64,QUJD',
      imageWidthPx: 120,
      imageHeightPx: 80,
    }
    const doc = blocksToPmDoc([block])
    doc.content!.push(doc.content![0])
    const plan = pmDocToSavePlan(doc, [block])
    expect(plan.saveBlocks).toHaveLength(2)
    expect(plan.saveBlocks[0]).toEqual({ kind: 'original', docxIndex: 0 })
    expect(plan.saveBlocks[1]).toEqual({
      kind: 'image',
      image: { base64: 'QUJD', mime: 'image/png', widthPx: 120, heightPx: 80 },
    })
  })

  it('clones originalXml for a duplicated passthrough, stripping bookmark/comment anchors', () => {
    const block: Block = {
      id: 'b0',
      type: 'passthrough',
      docxIndex: 0,
      originalXml:
        '<w:p><w:bookmarkStart w:id="1" w:name="bm"/><w:r><w:t>x</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>',
    }
    const doc = blocksToPmDoc([block])
    doc.content!.push(doc.content![0])
    const plan = pmDocToSavePlan(doc, [block])
    expect(plan.saveBlocks[0]).toEqual({ kind: 'original', docxIndex: 0 })
    const copy = plan.saveBlocks[1]
    if (copy.kind !== 'xml') throw new Error(`expected xml, got ${copy.kind}`)
    expect(copy.xml).toBe('<w:p><w:r><w:t>x</w:t></w:r></w:p>')
  })
})

describe('split twin bookmark/comment anchors', () => {
  it('emits bookmarks and comment endpoints only on the anchor, not the twin', () => {
    const block: Block = {
      id: 'b0',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'hello world' }],
      bookmarks: ['bm'],
      hiddenBookmarks: ['_Toc1'],
      commentStarts: ['7'],
      commentEnds: ['7'],
      commentStartOffsets: { '7': 2 },
      commentEndOffsets: { '7': 8 },
    }
    const node = blocksToPmDoc([block]).content![0]
    const doc: PmNode = {
      type: 'doc',
      content: [
        { ...node, content: [{ type: 'text', text: 'hello ' }] },
        { ...node, content: [{ type: 'text', text: 'world' }] },
      ],
    }
    const plan = pmDocToSavePlan(doc, [block])
    const [anchor, twin] = plan.saveBlocks
    if (anchor.kind !== 'generated' || twin.kind !== 'generated') {
      throw new Error('expected two generated blocks')
    }
    expect(anchor.block.bookmarks).toEqual(['bm'])
    expect(anchor.block.commentEnds).toEqual(['7'])
    expect(anchor.block.commentStartOffsets).toEqual({ '7': 2 })
    expect(anchor.block.commentEndOffsets).toEqual({ '7': 6 })
    expect(twin.block.bookmarks).toBeUndefined()
    expect(twin.block.hiddenBookmarks).toBeUndefined()
    expect(twin.block.commentStarts).toBeUndefined()
    expect(twin.block.commentEnds).toBeUndefined()
    expect(twin.block.commentStartOffsets).toBeUndefined()
    expect(twin.block.commentEndOffsets).toBeUndefined()
  })
})

describe('cross-paragraph comment endpoint rebasing', () => {
  it.each([
    {
      label: 'ruby',
      runs: [
        {
          text: 'AB',
          ruby: {
            rt: 'ruby',
            xml:
              '<w:ruby><w:rubyPr/><w:rt><w:r><w:t>ruby</w:t></w:r></w:rt>' +
              '<w:rubyBase><w:r><w:t>AB</w:t></w:r></w:rubyBase></w:ruby>',
          },
        },
        { text: 'tail' },
      ] satisfies Run[],
    },
    {
      label: 'inline math',
      runs: [
        { text: 'XY', math: { omml: '<m:oMath><m:r><m:t>XY</m:t></m:r></m:oMath>' } },
        { text: 'tail' },
      ] satisfies Run[],
    },
    {
      label: 'note reference',
      runs: [
        { text: '12', noteRef: { kind: 'footnote' as const, id: '12' } },
        { text: 'tail' },
      ] satisfies Run[],
    },
  ])('maps UTF-16 endpoints across a $label atom using PM positions', ({ label, runs }) => {
    const block: Block = {
      id: `atom-${label}`,
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs,
      commentStarts: ['7'],
      commentStartOffsets: { '7': 2 },
      commentEnds: ['8'],
      commentEndOffsets: { '8': 2 },
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })

    editor.commands.insertContentAt(3, 'X')

    const attrs = (editor.getJSON() as PmNode).content?.[0].attrs
    expect(attrs?.commentStartOffsets).toEqual({ '7': 2 })
    expect(attrs?.commentEndOffsets).toEqual({ '8': 2 })
    const saved = pmDocToSavePlan(editor.getJSON() as PmNode, [block]).saveBlocks[0]
    if (saved.kind !== 'generated') throw new Error(`expected generated, got ${saved.kind}`)
    expect(saved.block.commentStartOffsets).toEqual({ '7': 2 })
    expect(saved.block.commentEndOffsets).toEqual({ '8': 2 })
    editor.destroy()
  })

  it('updates only the endpoint owner when its mapped endpoint changes', () => {
    const endpointBlock: Block = {
      id: 'endpoint-owner',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'alpha' }],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 0 },
    }
    const unrelatedBlock: Block = {
      id: 'unrelated',
      type: 'paragraph',
      docxIndex: 1,
      originalXml: '<w:p/>',
      runs: [{ text: 'beta' }],
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([endpointBlock, unrelatedBlock]) as never,
    })
    const unrelatedBefore = structuredClone((editor.getJSON() as PmNode).content?.[1].attrs)
    let appendedStepCount = 0
    editor.on('transaction', ({ appendedTransactions }) => {
      appendedStepCount = appendedTransactions.reduce(
        (count, transaction) => count + transaction.steps.length,
        0,
      )
    })

    editor.commands.insertContentAt(1, 'X')

    const json = editor.getJSON() as PmNode
    expect(json.content?.[0].attrs?.commentStartOffsets).toEqual({ '7': 1 })
    expect(json.content?.[1].attrs).toEqual(unrelatedBefore)
    expect(appendedStepCount).toBe(1)
    editor.destroy()
  })

  it('does not stamp any block when an unrelated new paragraph leaves endpoints unchanged', () => {
    const endpointBlock: Block = {
      id: 'stable-endpoint-owner',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'alpha' }],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 2 },
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([endpointBlock]) as never,
    })
    const ownerBefore = structuredClone((editor.getJSON() as PmNode).content?.[0].attrs)
    let appendedStepCount = 0
    editor.on('transaction', ({ appendedTransactions }) => {
      appendedStepCount = appendedTransactions.reduce(
        (count, transaction) => count + transaction.steps.length,
        0,
      )
    })
    const paragraph = editor.schema.nodes.docParagraph.create(
      undefined,
      editor.schema.text('unrelated'),
    )

    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, paragraph))

    const json = editor.getJSON() as PmNode
    expect(json.content?.[0].attrs).toEqual(ownerBefore)
    expect(json.content?.[1].attrs?.commentEndpointsMapped).toBe(false)
    expect(appendedStepCount).toBe(0)
    editor.destroy()
  })

  it('preserves sparse legacy endpoint maps without an unrelated markup step', () => {
    const endpointBlock: Block = {
      id: 'legacy-sparse-endpoint-owner',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'alpha' }],
      commentStarts: ['7'],
      commentEnds: ['8'],
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([endpointBlock]) as never,
    })
    const ownerBefore = structuredClone((editor.getJSON() as PmNode).content?.[0].attrs)
    let appendedStepCount = 0
    editor.on('transaction', ({ appendedTransactions }) => {
      appendedStepCount = appendedTransactions.reduce(
        (count, transaction) => count + transaction.steps.length,
        0,
      )
    })
    const paragraph = editor.schema.nodes.docParagraph.create(
      undefined,
      editor.schema.text('unrelated'),
    )

    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, paragraph))

    const json = editor.getJSON() as PmNode
    expect(json.content?.[0].attrs).toEqual(ownerBefore)
    expect(appendedStepCount).toBe(0)
    editor.destroy()
  })

  it('uses right/left association at the exact boundary after a ruby atom', () => {
    const rubyXml =
      '<w:ruby><w:rubyPr/><w:rt><w:r><w:t>ruby</w:t></w:r></w:rt>' +
      '<w:rubyBase><w:r><w:t>AB</w:t></w:r></w:rubyBase></w:ruby>'
    const block: Block = {
      id: 'ruby-boundary-association',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [{ text: 'AB', ruby: { rt: 'ruby', xml: rubyXml } }, { text: 'tail' }],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 2 },
      commentEnds: ['8'],
      commentEndOffsets: { '8': 2 },
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })

    editor.commands.insertContentAt(2, 'X')

    const attrs = (editor.getJSON() as PmNode).content?.[0].attrs
    expect(attrs?.commentStartOffsets).toEqual({ '7': 3 })
    expect(attrs?.commentEndOffsets).toEqual({ '8': 2 })
    editor.destroy()
  })

  it('uses right/left association at the exact boundary after an inline-math atom', () => {
    const block: Block = {
      id: 'math-boundary-association',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p/>',
      runs: [
        { text: 'XY', math: { omml: '<m:oMath><m:r><m:t>XY</m:t></m:r></m:oMath>' } },
        { text: 'tail' },
      ],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 2 },
      commentEnds: ['8'],
      commentEndOffsets: { '8': 2 },
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })

    editor.commands.insertContentAt(2, 'X')

    const attrs = (editor.getJSON() as PmNode).content?.[0].attrs
    expect(attrs?.commentStartOffsets).toEqual({ '7': 3 })
    expect(attrs?.commentEndOffsets).toEqual({ '8': 2 })
    editor.destroy()
  })

  it.each([
    {
      label: 'insertion before the endpoints',
      edit: (editor: Editor) => editor.commands.insertContentAt(1, 'X'),
      start: 3,
      end: 3,
    },
    {
      label: 'deletion across the endpoints',
      edit: (editor: Editor) => editor.commands.deleteRange({ from: 1, to: 4 }),
      start: 0,
      end: 0,
    },
    {
      label: 'replacement across the endpoints',
      edit: (editor: Editor) => editor.commands.insertContentAt({ from: 1, to: 4 }, 'WXYZ'),
      start: 4,
      end: 0,
    },
  ])('rebases exact offsets after an editor $label', ({ edit, start, end }) => {
    const block: Block = {
      id: 'comment-endpoints',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p><w:r><w:t>alpha</w:t></w:r></w:p>',
      runs: [{ text: 'alpha' }],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 2 },
      commentEnds: ['8'],
      commentEndOffsets: { '8': 2 },
    }
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })

    edit(editor)
    const editorJson = editor.getJSON() as PmNode
    expect(editorJson.content?.[0].attrs?.commentStartOffsets).toEqual({ '7': start })
    expect(editorJson.content?.[0].attrs?.commentEndOffsets).toEqual({ '8': end })
    const plan = pmDocToSavePlan(editorJson, [block])

    const saved = plan.saveBlocks[0]
    if (saved.kind !== 'generated') throw new Error(`expected generated, got ${saved.kind}`)
    expect(saved.block.commentStartOffsets).toEqual({ '7': start })
    expect(saved.block.commentEndOffsets).toEqual({ '8': end })
    editor.destroy()
  })

  it('uses transaction positions to distinguish identical repeated-text results', () => {
    const block: Block = {
      id: 'ambiguous-comment-endpoint',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: '<w:p><w:r><w:t>alpha</w:t></w:r></w:p>',
      runs: [{ text: 'alpha' }],
      commentStarts: ['7'],
      commentStartOffsets: { '7': 0 },
      commentEnds: ['8'],
      commentEndOffsets: { '8': 0 },
    }
    const editorAtStart = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })
    const editorAfterFirstCharacter = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc([block]) as never,
    })

    editorAtStart.commands.insertContentAt(1, 'a')
    editorAfterFirstCharacter.commands.insertContentAt(2, 'a')

    const atStart = (editorAtStart.getJSON() as PmNode).content?.[0].attrs
    const afterFirst = (editorAfterFirstCharacter.getJSON() as PmNode).content?.[0].attrs
    expect(atStart?.commentStartOffsets).toEqual({ '7': 1 })
    expect(atStart?.commentEndOffsets).toEqual({ '8': 0 })
    expect(afterFirst?.commentStartOffsets).toEqual({ '7': 0 })
    expect(afterFirst?.commentEndOffsets).toEqual({ '8': 0 })
    expect(editorAtStart.getText()).toBe('aalpha')
    expect(editorAfterFirstCharacter.getText()).toBe('aalpha')
    const startPlan = pmDocToSavePlan(editorAtStart.getJSON() as PmNode, [block]).saveBlocks[0]
    const afterFirstPlan = pmDocToSavePlan(editorAfterFirstCharacter.getJSON() as PmNode, [block])
      .saveBlocks[0]
    if (startPlan.kind !== 'generated' || afterFirstPlan.kind !== 'generated') {
      throw new Error('expected generated repeated-text paragraphs')
    }
    expect(startPlan.block.commentStartOffsets).toEqual({ '7': 1 })
    expect(afterFirstPlan.block.commentStartOffsets).toEqual({ '7': 0 })
    expect(editorAtStart.commands.undo()).toBe(true)
    expect(editorAtStart.getText()).toBe('alpha')
    expect((editorAtStart.getJSON() as PmNode).content?.[0].attrs?.commentStartOffsets).toEqual({
      '7': 0,
    })
    editorAtStart.destroy()
    editorAfterFirstCharacter.destroy()
  })
})
