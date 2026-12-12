/**
 * The per-block --doc-line-factor must follow the live text, not the
 * text the block had when its DOM was first rendered (blockAttrs bakes it into
 * toDOM output, which ProseMirror reuses while typing).
 */
import { Editor } from '@tiptap/core'
import { describe, expect, it } from 'vitest'
import { editorExtensions } from '../src/renderer/editor/extensions'

const factorOf = (editor: Editor, index = 0): string => {
  const p = editor.view.dom.querySelectorAll('p')[index] as HTMLElement
  return p.style.getPropertyValue('--doc-line-factor')
}

describe('live line-height factor decorations', () => {
  it('typing CJK into a paragraph created empty adds an eastAsia run without enlarging the ancestor', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    // Created empty: no per-block factor, inherits the document-level variable
    expect(factorOf(editor)).toBe('')

    editor.commands.insertContentAt(1, '中文正文')
    expect(factorOf(editor)).toBe('var(--doc-ascii-style-factor,1.2)')
    expect(editor.view.dom.querySelector('[data-live-line-factor="eastAsia"]')?.textContent).toBe(
      '中文正文',
    )

    editor.destroy()
  })

  it('replacing CJK text with Western text switches the factor back to 1.2', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [{ type: 'docParagraph', content: [{ type: 'text', text: '中文' }] }],
      } as never,
    })
    expect(factorOf(editor)).toBe('var(--doc-ascii-style-factor,1.2)')

    editor.commands.setTextSelection({ from: 1, to: 3 })
    editor.commands.insertContent('latin')
    expect(factorOf(editor)).toBe('var(--doc-ascii-style-factor,1.2)')
    expect(editor.view.dom.querySelector('[data-live-line-factor="ascii"]')?.textContent).toBe(
      'latin',
    )

    editor.destroy()
  })

  it('uses an explicit run size as the paragraph strut and preserves direct zero spacing', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            attrs: { styleId: 'CorpDefault', spaceAfter: 0 },
            content: [
              {
                type: 'text',
                text: '中文',
                marks: [
                  {
                    type: 'docTextStyle',
                    attrs: { font: 'Kaiti SC', sizeHalfPoints: 21 },
                  },
                ],
              },
            ],
          },
        ],
      } as never,
    })
    const paragraph = editor.view.dom.querySelector('p') as HTMLElement

    expect(paragraph.style.fontSize).toBe('10.5pt')
    expect(paragraph.style.marginBottom).toBe('0pt')

    editor.destroy()
  })

  it.each([
    [
      'Western style with direct Kaiti',
      'Western',
      [{ text: '中文', font: 'Kaiti SC' }],
      String(12 / 7),
    ],
    ['Kaiti style with direct Western', 'Kaiti', [{ text: '中文', font: 'Arial' }], '1.2'],
    [
      'mixed inherited Kaiti and direct Western',
      'Kaiti',
      [{ text: '中文' }, { text: 'latin', font: 'Arial' }],
      'var(--doc-ascii-style-factor,1.2)',
    ],
  ])('uses run-font precedence for %s', (_label, styleId, runs, expected) => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            attrs: { styleId },
            content: runs.map((run) => ({
              type: 'text',
              text: run.text,
              ...(run.font ? { marks: [{ type: 'docTextStyle', attrs: { font: run.font } }] } : {}),
            })),
          },
        ],
      } as never,
    })

    expect(factorOf(editor)).toBe(expected)
    editor.destroy()
  })

  it('keeps Western outer lines low while a direct Kaiti middle line expands locally', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            attrs: { lineRule: 'auto', lineSpacing: 1.8, lineRawTwips: 432 },
            content: [
              { type: 'text', text: 'western line' },
              { type: 'hardBreak' },
              {
                type: 'text',
                text: '中文中间行',
                marks: [{ type: 'docTextStyle', attrs: { font: 'Kaiti SC' } }],
              },
              { type: 'hardBreak' },
              { type: 'text', text: 'western tail' },
            ],
          },
        ],
      } as never,
    })
    const paragraph = editor.view.dom.querySelector('p') as HTMLElement
    const live = [...editor.view.dom.querySelectorAll<HTMLElement>('[data-live-line-factor]')]
    const kaiti = editor.view.dom.querySelector<HTMLElement>('[data-run-line-factor]')
    expect(paragraph.style.getPropertyValue('--doc-line-factor')).toBe(
      'var(--doc-ascii-style-factor,1.2)',
    )
    expect(live.map((span) => span.textContent)).toEqual(['western line', 'western tail'])
    expect(kaiti?.dataset.runLineFactor).toBe(String(12 / 7))

    editor.commands.setTextSelection({ from: 1, to: 13 })
    editor.commands.insertContent('替换中文')
    expect(editor.view.dom.querySelector('[data-live-line-factor="eastAsia"]')?.textContent).toBe(
      '替换中文',
    )
    editor.destroy()
  })

  it('reclassifies display-only marks when CJK is typed after imported Latin text', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [
              {
                type: 'text',
                text: 'Latin',
                marks: [
                  {
                    type: 'docTextStyle',
                    attrs: {
                      displayFont: 'Times New Roman',
                      lineFactor: 1.2,
                      lineRule: 'auto',
                      lineSpacing: 1,
                    },
                  },
                ],
              },
            ],
          },
        ],
      } as never,
    })

    editor.commands.setTextSelection(6)
    editor.commands.insertContent('中文')

    const live = [...editor.view.dom.querySelectorAll<HTMLElement>('[data-live-line-factor]')]
    expect(live.map((span) => [span.dataset.liveLineFactor, span.textContent])).toEqual([
      ['ascii', 'Latin'],
      ['eastAsia', '中文'],
    ])
    expect(live[0]?.style.fontFamily).toBe('var(--doc-ascii-style-font-family)')
    expect(live[1]?.style.fontFamily).toBe('var(--doc-eastasia-style-font-family)')
    expect(live[1]?.style.lineHeight).toContain('--doc-eastasia-style-factor')

    editor.destroy()
  })
})
