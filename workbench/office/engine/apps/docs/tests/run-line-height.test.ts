import { Editor } from '@tiptap/core'
import type { Block, DocDefaults, StyleInfo } from '@genoffice/docx-engine'
import { describe, expect, it } from 'vitest'
import { blocksToPmDoc, inlineToRuns } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { cssLineHeight, lineHeightFactor } from '../src/renderer/line-metrics'

const KAITI_FACTOR = String(12 / 7)

function style(
  styleId: string,
  type: StyleInfo['type'],
  display: NonNullable<StyleInfo['display']>,
): StyleInfo {
  return { styleId, name: styleId, type, display }
}

function paragraph(
  runs: NonNullable<Block['runs']>,
  options: Pick<Block, 'styleId' | 'format'> = {},
): Block {
  return {
    id: 'line-height-test',
    type: 'paragraph',
    docxIndex: 0,
    originalXml: '',
    runs,
    ...options,
  }
}

function render(
  block: Block,
  styles: Map<string, StyleInfo>,
  docDefaults?: DocDefaults,
): { editor: Editor; paragraph: HTMLElement; spans: HTMLElement[] } {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: blocksToPmDoc([block], styles, docDefaults) as never,
  })
  return {
    editor,
    paragraph: editor.view.dom.querySelector('p') as HTMLElement,
    spans: [...editor.view.dom.querySelectorAll<HTMLElement>('[data-run-line-factor]')],
  }
}

describe('run-local Word line-height geometry', () => {
  it('resolves font precedence as direct run > character style > paragraph style > defaults', () => {
    const styles = new Map<string, StyleInfo>([
      ['ParagraphKaiti', style('ParagraphKaiti', 'paragraph', { font: 'Kaiti SC' })],
      ['CharacterKaiti', style('CharacterKaiti', 'character', { font: 'Kaiti SC' })],
      ['CharacterArial', style('CharacterArial', 'character', { font: 'Arial' })],
    ])
    const block = paragraph(
      [
        { text: 'direct', styleId: 'CharacterKaiti', font: 'Arial' },
        { text: 'character', styleId: 'CharacterKaiti' },
        { text: 'paragraph' },
      ],
      { styleId: 'ParagraphKaiti' },
    )
    const { editor, spans } = render(block, styles, { eastAsiaFont: 'SimSun' })

    expect(spans.map((span) => span.dataset.runLineFactor)).toEqual([
      '1.2',
      KAITI_FACTOR,
      KAITI_FACTOR,
    ])
    editor.destroy()

    const defaultsOnly = render(paragraph([{ text: 'default' }]), new Map(), {
      asciiFont: 'Arial',
      eastAsiaFont: 'SimSun',
    })
    expect(defaultsOnly.spans[0].dataset.runLineFactor).toBe('1.2')
    defaultsOnly.editor.destroy()
  })

  it('selects paragraph ascii versus eastAsia font by actual run script', () => {
    const styles = new Map<string, StyleInfo>([
      [
        'DualScript',
        style('DualScript', 'paragraph', {
          font: 'Kaiti SC',
          asciiFont: 'Times New Roman',
          eastAsiaFont: 'Kaiti SC',
        }),
      ],
    ])
    const rendered = render(
      paragraph([{ text: 'Latin bibliography text' }, { text: '少量中文' }], {
        styleId: 'DualScript',
      }),
      styles,
    )
    expect(rendered.paragraph.style.getPropertyValue('--doc-line-factor')).toBe('1.2')
    expect(rendered.spans.map((span) => span.dataset.runLineFactor)).toEqual(['1.2', KAITI_FACTOR])
    rendered.editor.destroy()

    const lines = render(
      paragraph([{ text: 'Latin first\n中文中间\nLatin last' }], { styleId: 'DualScript' }),
      styles,
    )
    expect(lines.spans.map((span) => [span.textContent, span.dataset.runLineFactor])).toEqual([
      ['Latin first', '1.2'],
      ['中文中间', KAITI_FACTOR],
      ['Latin last', '1.2'],
    ])
    lines.editor.destroy()
  })

  it('keeps a long paragraph base strut small and expands only its middle Kaiti line', () => {
    const styles = new Map<string, StyleInfo>([
      ['Body', style('Body', 'paragraph', { font: 'Arial', lineSpacing: 1 })],
      ['Kaiti', style('Kaiti', 'character', { font: 'Kaiti SC' })],
    ])
    const {
      editor,
      paragraph: p,
      spans,
    } = render(
      paragraph(
        [
          { text: `${'western '.repeat(30)}\n` },
          { text: `${'中文'.repeat(30)}\n`, styleId: 'Kaiti' },
          { text: 'western '.repeat(30) },
        ],
        { styleId: 'Body' },
      ),
      styles,
    )

    // The paragraph strut is Western. The middle span alone contributes the
    // taller inline line box, so blank/Western lines are not globally enlarged.
    expect(p.style.getPropertyValue('--doc-line-factor')).toBe('1.2')
    expect(p.style.lineHeight).toBe('1.2')
    expect(p.style.getPropertyValue('--doc-line-spacing')).toBe('1')
    expect(p.style.getPropertyValue('--doc-run-line-height')).toBe('')
    expect(spans.map((span) => span.style.lineHeight)).toEqual([
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
    ])
    editor.destroy()
  })

  it('uses the tallest run only on a mixed-font line and honors a Western direct override', () => {
    const styles = new Map<string, StyleInfo>([
      ['BodyKaiti', style('BodyKaiti', 'paragraph', { font: 'Kaiti SC' })],
      ['Kaiti', style('Kaiti', 'character', { font: 'Kaiti SC' })],
    ])
    const mixed = render(
      paragraph(
        [
          { text: 'western', font: 'Arial' },
          { text: '中文', styleId: 'Kaiti' },
        ],
        { styleId: 'BodyKaiti' },
      ),
      styles,
    )
    expect(mixed.paragraph.style.getPropertyValue('--doc-line-factor')).toBe('1.2')
    expect(mixed.spans.map((span) => span.style.lineHeight)).toEqual([
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
    ])
    mixed.editor.destroy()

    const overridden = render(
      paragraph([{ text: '中文', font: 'Arial' }], { styleId: 'BodyKaiti' }),
      styles,
    )
    expect(overridden.paragraph.style.getPropertyValue('--doc-line-factor')).toBe('1.2')
    expect(overridden.spans[0].style.lineHeight).toBe(
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
    )
    overridden.editor.destroy()
  })

  it('inherits auto/atLeast/exact from the paragraph and exact never grows for Kaiti', () => {
    const styles = new Map<string, StyleInfo>([
      [
        'Auto',
        style('Auto', 'paragraph', {
          font: 'Arial',
          lineRule: 'auto',
          lineSpacing: 1.8,
          lineRawTwips: 432,
        }),
      ],
      ['Kaiti', style('Kaiti', 'character', { font: 'Kaiti SC' })],
    ])

    const auto = render(
      paragraph([{ text: '中文', styleId: 'Kaiti' }], { styleId: 'Auto' }),
      styles,
    )
    expect(auto.spans[0].style.lineHeight).toBe(
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
    )

    // Paragraph formatting is editable after load. Inline metrics must follow
    // the live node attrs instead of freezing the inherited 1.8× at conversion.
    auto.editor.commands.updateAttributes('docParagraph', {
      lineRule: 'auto',
      lineRawTwips: 480,
      lineSpacing: 2,
    })
    const liveParagraph = auto.editor.view.dom.querySelector('p') as HTMLElement
    const liveSpan = auto.editor.view.dom.querySelector('[data-run-line-factor]') as HTMLElement
    expect(liveParagraph.style.lineHeight).toBe(String((12 / 7) * 2))
    expect(liveParagraph.style.getPropertyValue('--doc-line-spacing')).toBe('2')
    expect(liveParagraph.style.getPropertyValue('--doc-run-line-height')).toBe('')
    expect(liveSpan.style.lineHeight).toBe(
      'calc(var(--doc-run-line-factor,1.2) * var(--doc-line-spacing,1))',
    )
    auto.editor.destroy()

    const atLeast = render(
      paragraph([{ text: '中文', styleId: 'Kaiti' }], {
        styleId: 'Auto',
        format: { lineRule: 'atLeast', lineRawTwips: 240 },
      }),
      styles,
    )
    // jsdom's CSS parser does not retain max(); the explicit geometry data
    // attribute verifies the production DOM value without relying on that gap.
    expect(atLeast.spans[0].dataset.runLineHeight).toBe(`max(12.0pt, ${KAITI_FACTOR}em)`)
    atLeast.editor.destroy()

    const exact = render(
      paragraph([{ text: '中文', styleId: 'Kaiti' }], {
        styleId: 'Auto',
        format: { lineRule: 'exact', lineRawTwips: 240 },
      }),
      styles,
    )
    expect(exact.paragraph.style.lineHeight).toBe('12pt')
    expect(exact.spans[0].style.lineHeight).toBe('12pt')
    exact.editor.destroy()
  })

  it('builds the same local CSS values through the shared line-height helper', () => {
    expect(cssLineHeight('auto', 432, 1.8, KAITI_FACTOR)).toBe(String((12 / 7) * 1.8))
    expect(cssLineHeight('atLeast', 240, undefined, KAITI_FACTOR)).toBe(
      `max(12.0pt, ${KAITI_FACTOR}em)`,
    )
    expect(cssLineHeight('exact', 240, undefined, String(lineHeightFactor('Kaiti SC')))).toBe(
      '12.0pt',
    )
  })

  it('splits an unbroken mixed-script field run into display spans without changing semantics', () => {
    const source = [
      {
        text: 'Western中文Tail',
        instrField: 'BIBLIOGRAPHY',
        fieldInstanceId: 'field-1',
      },
    ]
    const styles = new Map<string, StyleInfo>([
      [
        'DualScript',
        style('DualScript', 'paragraph', {
          asciiFont: 'Times New Roman',
          eastAsiaFont: 'Kaiti SC',
          lineSpacing: 1.3,
        }),
      ],
    ])
    const pm = blocksToPmDoc([paragraph(source, { styleId: 'DualScript' })], styles)
    const content = pm.content![0].content!

    expect(content.map((node) => node.text)).toEqual(['Western', '中文', 'Tail'])
    expect(
      content.map(
        (node) => node.marks?.find((mark) => mark.type === 'docTextStyle')?.attrs?.lineFactor,
      ),
    ).toEqual([1.2, 12 / 7, 1.2])
    expect(
      content.every((node) =>
        node.marks?.some(
          (mark) =>
            mark.type === 'instrField' &&
            mark.attrs?.instr === 'BIBLIOGRAPHY' &&
            mark.attrs?.instanceId === 'field-1',
        ),
      ),
    ).toBe(true)
    expect(inlineToRuns(content)).toEqual(source)
  })

  it('applies an effective character-style font for display without writing a direct run font', () => {
    const source = [{ text: '中文', styleId: 'KaitiCharacter' }]
    const styles = new Map<string, StyleInfo>([
      ['Body', style('Body', 'paragraph', { asciiFont: 'Arial', eastAsiaFont: 'Arial' })],
      ['KaitiCharacter', style('KaitiCharacter', 'character', { eastAsiaFont: 'Kaiti SC' })],
    ])
    const rendered = render(paragraph(source, { styleId: 'Body' }), styles)

    expect(rendered.spans[0].style.fontFamily).toContain('Kaiti SC')
    expect(inlineToRuns(rendered.editor.getJSON().content![0].content! as never)).toEqual(source)
    rendered.editor.destroy()
  })
})
